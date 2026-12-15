import { Device } from '../models/Device';

/** A legacy ESP32 device is offline after this long without any MQTT message (heartbeat ≈ 10 s). */
export const DEVICE_OFFLINE_AFTER_MS = 90_000;
/** How often server.ts runs the sweep. */
export const DEVICE_OFFLINE_SWEEP_INTERVAL_MS = 15_000;

/**
 * Mark legacy devices offline from the database (audit OPS-05).
 *
 * The old check walked an in-memory map of "last message" times, which was empty after every restart:
 * a device that was online before a deploy and then went silent stayed online forever. The sweep now
 * reads `lastSeen` (written by every devices/<id>/online|data message in server.ts), so it survives
 * restarts. Each device is switched with a conditional update, so a device that reported in between
 * is left alone, and `deviceStatus` is emitted to its owner-only room.
 */
export async function markSilentDevicesOffline(deps: {
  emit?: (room: string, event: string, data: unknown) => void;
  now?: number;
} = {}): Promise<string[]> {
  const cutoff = new Date((deps.now ?? Date.now()) - DEVICE_OFFLINE_AFTER_MS);
  const silent = { status: 'online' as const, $or: [{ lastSeen: { $lt: cutoff } }, { lastSeen: { $exists: false } }] };
  const candidates: any[] = await Device.find(silent).select('_id name');
  const marked: string[] = [];
  for (const device of candidates) {
    const r: any = await Device.updateOne({ _id: device._id, ...silent }, { $set: { status: 'offline' } });
    if (!(r?.matchedCount ?? r?.n)) continue;
    marked.push(String(device._id));
    deps.emit?.(`device_${device._id}`, 'deviceStatus', { deviceId: device._id, status: 'offline' });
  }
  if (marked.length > 0) console.log(`[Devices] ${marked.length} device(s) marked offline (no message for ${DEVICE_OFFLINE_AFTER_MS / 1000}s)`);
  return marked;
}

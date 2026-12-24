/**
 * Device lookup for the legacy `devices/{segment}/...` MQTT topics (audit M-05).
 *
 * The router used to try a case-insensitive suffix regex (`/\/{segment}$/i`) on every message
 * that missed the exact topic, which no index can serve, and ran `Device.find({})` over the
 * whole collection for every unknown `online` message just to build a debug log line.
 *
 * Every step here is an index hit, tried in order, first match wins:
 *   1. `mqttTopic === 'devices/{segment}'`            (unique index; every registered device)
 *   2. `mqttTopicKey === segment.toLowerCase()`        (index; legacy free-form topics)
 *   3. `_id === segment` when it is a 24-hex ObjectId (SCADA firmware uses the _id as segment)
 * An unknown segment costs at most three indexed reads and never a collection scan.
 */
import { Device, mqttTopicKeyOf } from '../models/Device';

/** MQTT topic levels are short; anything longer is not a device id and is never looked up. */
const MAX_SEGMENT_LENGTH = 128;
const OBJECT_ID = /^[0-9a-f]{24}$/i;

/** The ordered lookup filters for a topic segment ([] for an empty, oversized or wildcard one). */
export function deviceTopicFilters(segment: unknown): Array<Record<string, unknown>> {
  if (typeof segment !== 'string') return [];
  if (!segment || segment.length > MAX_SEGMENT_LENGTH || /[/+#\s]/.test(segment)) return [];
  const filters: Array<Record<string, unknown>> = [
    { mqttTopic: `devices/${segment}` },
    { mqttTopicKey: segment.toLowerCase() },
  ];
  if (OBJECT_ID.test(segment)) filters.push({ _id: segment });
  return filters;
}

/**
 * findOneAndUpdate on the first device the segment resolves to. Returns the lean result (shaped by
 * `options.projection`), or null when no device matches.
 */
export async function updateDeviceByTopicSegment<T>(
  segment: string,
  update: Record<string, unknown>,
  options: { returnDocument?: 'after' | 'before'; projection?: Record<string, number> } = {},
): Promise<T | null> {
  for (const filter of deviceTopicFilters(segment)) {
    const found = await Device.findOneAndUpdate(filter, update, { ...options, lean: true });
    if (found) return found as unknown as T;
  }
  return null;
}

/**
 * One-off start-up backfill of `mqttTopicKey` for devices saved before the field existed, in
 * batches (never the whole collection in memory). Returns how many were updated.
 */
export async function backfillDeviceTopicKeys(batchSize = 500): Promise<number> {
  let total = 0;
  for (;;) {
    const docs = await Device.find({ mqttTopicKey: { $exists: false } }, { mqttTopic: 1 }).limit(batchSize).lean();
    if (!docs.length) break;
    await Promise.all(docs.map((d: any) =>
      // '' for a device with no usable topic, so it is not selected again.
      Device.updateOne({ _id: d._id }, { $set: { mqttTopicKey: mqttTopicKeyOf(d.mqttTopic) ?? '' } })));
    total += docs.length;
    if (docs.length < batchSize) break;
  }
  return total;
}

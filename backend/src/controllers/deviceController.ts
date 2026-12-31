import { Request, Response } from 'express';
import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { Device } from '../models/Device';
import { Manifold } from '../models/Manifold';
import { Valve } from '../models/Valve';
import { DeviceData } from '../models/DeviceData';
import { logActivity } from '../utils/logActivity';
import { generateApiKey, hashApiKey, verifyApiKey } from '../utils/apiKeys';
import { issueDeviceCommand, parseDeviceControl } from '../services/deviceCommands';
import { offNotConfirmedBody, switchOffAndConfirm } from '../services/valveCommands';
import { getRedis } from '../services/redis';
import { ownerListParams, setListHeaders } from '../utils/queryParams';

// ─── Pair Code Store ──────────────────────────────────────────────────────────
// Single-use, 10-minute expiry. With REDIS_URL the codes live in Redis (key spaceiot:pair:<code>,
// SET NX PX), so any backend instance can redeem a code another instance issued; without Redis
// they live in this in-memory map (single instance; a restart forgets them, and the user simply
// generates a new code).
export const pairCodes = new Map<string, { userId: string; expiresAt: number }>();
export const PAIR_CODE_TTL_MS = 10 * 60 * 1000;
const pairKey = (code: string) => `spaceiot:pair:${code}`;
type PairEntry = { userId: string; expiresAt: number };

/** Issue a fresh, unused code for the user. */
export async function issuePairCode(userId: string, now = Date.now()): Promise<string> {
  const entry: PairEntry = { userId, expiresAt: now + PAIR_CODE_TTL_MS };
  const redis = getRedis();
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = newPairCode();
    if (redis) {
      try {
        if ((await redis.set(pairKey(code), JSON.stringify(entry), { NX: true, PX: PAIR_CODE_TTL_MS } as any)) === 'OK') return code;
        continue;
      } catch (err) {
        console.error('[Devices] Pair code store (Redis) failed; using memory:', (err as Error).message);
      }
    }
    for (const [c, e] of pairCodes) if (e.expiresAt <= now) pairCodes.delete(c);
    if (!pairCodes.has(code)) { pairCodes.set(code, entry); return code; }
  }
  throw new Error('Could not allocate a pair code');
}

/** The unexpired entry for a code (not consumed), or null. */
export async function lookupPairCode(raw: unknown): Promise<PairEntry | null> {
  if (typeof raw !== 'string' || !raw) return null;
  const code = raw.toUpperCase();
  const redis = getRedis();
  if (redis) {
    try {
      const stored = await redis.get(pairKey(code));
      if (stored) {
        const e = JSON.parse(String(stored)) as PairEntry;
        if (e && typeof e.userId === 'string' && e.expiresAt > Date.now()) return e;
      }
    } catch (err) {
      console.error('[Devices] Pair code lookup (Redis) failed:', (err as Error).message);
    }
  }
  const local = pairCodes.get(code);
  return local && local.expiresAt > Date.now() ? local : null;
}

export async function consumePairCode(raw: unknown): Promise<void> {
  if (typeof raw !== 'string' || !raw) return;
  const code = raw.toUpperCase();
  pairCodes.delete(code);
  const redis = getRedis();
  if (redis) {
    try { await redis.del(pairKey(code)); } catch { /* expires by itself */ }
  }
}

/** Unambiguous upper-case alphabet (no 0/O, 1/I/L). */
export const PAIR_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const PAIR_CODE_LENGTH = 6;

/** Cryptographically random pair code (security Phase 1, M2: crypto.randomInt, not Math.random). */
export function newPairCode(): string {
  let code = '';
  for (let i = 0; i < PAIR_CODE_LENGTH; i++) code += PAIR_CODE_ALPHABET[crypto.randomInt(PAIR_CODE_ALPHABET.length)];
  return code;
}

export const generatePairCode = async (req: Request, res: Response) => {
  try {
    const code = await issuePairCode(req.user._id.toString());
    res.json({ code, expiresIn: PAIR_CODE_TTL_MS / 1000 });
  } catch (error) {
    res.status(500).json({ error: 'Error generating pair code' });
  }
};

export const createDevice = async (req: Request, res: Response) => {
  try {
    let { name, type, mqttTopic } = req.body;

    // Validate the MQTT topic format
    if (!mqttTopic) {
      return res.status(400).json({ error: 'MQTT topic is required' });
    }

    // If the topic doesn't already start with "devices/", add it
    if (!mqttTopic.startsWith('devices/')) {
      console.log(`Adding 'devices/' prefix to topic: ${mqttTopic}`);
      mqttTopic = `devices/${mqttTopic}`;
    }

    console.log(`Creating device with name: ${name}, type: ${type}, topic: ${mqttTopic}`);

    const device = new Device({
      name,
      type,
      mqttTopic,
      owner: req.user._id
    });

    await device.save();
    console.log(`Device created successfully with ID: ${device._id}`);
    res.status(201).json(device);
  } catch (error) {
    console.error('Error creating device:', error);
    res.status(500).json({ error: 'Error creating device' });
  }
};

export const getDevices = async (req: Request, res: Response) => {
  try {
    // Capped and pageable (L-06): ?page=&limit=, totals in X-Total-Count / X-Page / X-Limit.
    const { page, limit, skip } = ownerListParams(req.query);
    const filter = { owner: req.user._id };
    const [devices, total] = await Promise.all([
      Device.find(filter).sort('-lastSeen').skip(skip).limit(limit),
      Device.countDocuments(filter),
    ]);
    setListHeaders(res, total, page, limit);
    res.json(devices);
  } catch (error) {
    console.error('Error fetching devices:', error);
    res.status(500).json({ error: 'Error fetching devices' });
  }
};

export const getDevice = async (req: Request, res: Response) => {
  try {
    const device = await Device.findOne({ _id: req.params.id, owner: req.user._id });
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }
    res.json(device);
  } catch (error) {
    res.status(500).json({ error: 'Error fetching device' });
  }
};

// ─── Editable-field allowlist (H1) ────────────────────────────────────────────
// Only these fields can be changed through PUT /api/devices/:id. Everything else — owner,
// apiKey, macAddress, mqttTopic, status, lastSeen, lastData, firmwareVersion, ipAddress, _id,
// timestamps and any operator ($set, $unset …) — is ignored, never written.
const DEVICE_TYPES = ['switch', 'slider', 'sensor', 'chart'] as const;
const LABEL_MAX = 40;
const LABELS_MAX = 64;

export function buildDeviceUpdate(body: unknown): { $set: Record<string, unknown> } | { error: string } {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const $set: Record<string, unknown> = {};
  if (b.name !== undefined) {
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 80) return { error: 'name must be 1-80 characters' };
    $set.name = b.name.trim();
  }
  if (b.type !== undefined) {
    if (!(DEVICE_TYPES as readonly unknown[]).includes(b.type)) return { error: `type must be one of ${DEVICE_TYPES.join(', ')}` };
    $set.type = b.type;
  }
  if (b.settings !== undefined) {
    if (!b.settings || typeof b.settings !== 'object' || Array.isArray(b.settings)) return { error: 'settings must be an object' };
    if (Object.keys(b.settings).some((k) => k.startsWith('$') || k.includes('.'))) return { error: 'settings keys may not start with $ or contain dots' };
    $set.settings = b.settings;
  }
  for (const key of ['relayLabels', 'inputLabels'] as const) {
    const v = b[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.length > LABELS_MAX || v.some((x) => typeof x !== 'string' || x.length > LABEL_MAX)) {
      return { error: `${key} must be an array of up to ${LABELS_MAX} strings (max ${LABEL_MAX} characters each)` };
    }
    $set[key] = v.map((x: string) => x.trim());
  }
  return { $set };
}

export const updateDevice = async (req: Request, res: Response) => {
  try {
    const update = buildDeviceUpdate(req.body);
    if ('error' in update) return res.status(400).json({ error: update.error, code: 'VALIDATION_ERROR' });
    if (!Object.keys(update.$set).length) {
      const unchanged = await Device.findOne({ _id: req.params.id, owner: req.user._id });
      return unchanged ? res.json(unchanged) : res.status(404).json({ error: 'Device not found' });
    }
    const device = await Device.findOneAndUpdate(
      { _id: req.params.id, owner: req.user._id },
      update,
      { returnDocument: 'after', runValidators: true }
    );

    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    res.json(device);
  } catch (error) {
    res.status(500).json({ error: 'Error updating device' });
  }
};

export const deleteDevice = async (req: Request, res: Response) => {
  try {
    const filter = { _id: req.params.id, owner: req.user._id };
    const device = await Device.findOne(filter);

    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    // A board that drives a manifold cannot be reached any more once its record (and with it its
    // MQTT login) is gone, so its valves must be confirmed OFF first, as for deleting the manifold.
    const manifolds = await Manifold.find({ esp32DeviceId: device._id });
    if (manifolds.some((m) => String(m.owner) !== String(req.user._id))) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'Device not deleted: it is linked to a manifold you do not own.' });
    }
    const io = req.app.get('io');
    const unconfirmed = (await Promise.all(manifolds.map(async (manifold) => switchOffAndConfirm({
      manifold,
      valves: await Valve.find({ manifoldId: manifold._id }),
      issuedBy: req.user._id,
      publisher: req.app.get('mqttClient'),
      emit: io ? (room, event, data) => io.to(room).emit(event, data) : undefined,
    })))).flat();
    if (unconfirmed.length > 0) {
      return res.status(409).json(offNotConfirmedBody('Device', unconfirmed));
    }

    if (!(await Device.findOneAndDelete(filter))) {
      return res.status(404).json({ error: 'Device not found' });
    }

    res.json({ message: 'Device deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Error deleting device' });
  }
};

export const controlDevice = async (req: Request, res: Response) => {
  try {
    // Tracked command lifecycle (services/deviceCommands.ts, audit H-02): validated payload,
    // QoS 0 / no retain on devices/{_id}/control with a commandId, expiry, and `controlAck`
    // only when the device acknowledges. Sending never touches lastSeen / lastData.
    const parsed = parseDeviceControl(req.body);
    if (!parsed.ok) return res.status(400).json({ error: 'Invalid control command', message: parsed.message });

    const device = await Device.findOne({
      _id: req.params.id,
      owner: req.user._id
    });

    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    const mqttClient = req.app.get('mqttClient');
    if (!mqttClient) {
      return res.status(503).json({ error: 'MQTT service unavailable' });
    }

    const io = req.app.get('io');
    const command = await issueDeviceCommand({
      device,
      payload: parsed.payload,
      issuedBy: req.user._id,
      publisher: mqttClient,
      emit: io ? (room, event, data) => io.to(room).emit(event, data) : undefined,
    });
    void logActivity(req.user, command.status === 'SENT' ? 'DEVICE_CONTROL_SENT' : 'DEVICE_CONTROL_FAILED', 'devices', device.name, String(device._id), {
      topic: command.topic, payload: parsed.payload, commandId: command.commandId,
      ...(command.errorMessage ? { reason: command.errorMessage } : {}),
    });

    if (command.status !== 'SENT') {
      return res.status(503).json({ error: 'Command not sent', message: 'The MQTT broker did not accept the command', commandId: command.commandId, status: command.status });
    }
    // 202: accepted, not yet executed — the device's ACK arrives as the `controlAck` socket event.
    res.status(202).json({
      message: 'Control command sent; waiting for device acknowledgment',
      commandId: command.commandId,
      status: command.status,
      expiresAt: command.expiresAt,
    });
  } catch (error) {
    res.status(500).json({ error: 'Error controlling device' });
  }
};

// ─── Hardware identity helpers ────────────────────────────────────────────────

/** Canonical MAC "AA:BB:CC:DD:EE:FF", or null when the input is not exactly 12 hex digits. */
export function normalizeMac(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const hex = raw.trim().toUpperCase().replace(/[:\-.\s]/g, '');
  if (!/^[0-9A-F]{12}$/.test(hex)) return null;
  return hex.match(/.{2}/g)!.join(':');
}

/** Stored MAC spellings that identify the same hardware (legacy records may use - or lower case). */
const macVariants = (canonical: string): string[] => {
  const plain = canonical.replace(/:/g, '');
  return Array.from(new Set([canonical, canonical.toLowerCase(), canonical.replace(/:/g, '-'), canonical.replace(/:/g, '-').toLowerCase(), plain, plain.toLowerCase()]));
};

/**
 * Constant-time check of a presented API key against the stored (hashed or legacy plaintext) one.
 * A matching legacy plaintext key is upgraded to its hash (M4).
 */
async function keyMatches(deviceId: Types.ObjectId | string, presented: unknown, stored: string | undefined): Promise<boolean> {
  const verdict = verifyApiKey(presented, stored);
  if (verdict === 'legacy') await Device.updateOne({ _id: deviceId }, { $set: { apiKey: hashApiKey(presented as string) } });
  return verdict !== null;
}

/**
 * Broker endpoint for the firmware: a bare host name and the port. Never includes credentials.
 * The sketches pass `mqttBroker` to PubSubClient.setServer() as a DNS name, so "host:8883" fails there.
 */
export function brokerEndpoint(env: NodeJS.ProcessEnv = process.env) {
  const envPort = Number(env.MQTT_PORT) || 1883;
  const raw = env.MQTT_BROKER_URL?.trim();
  if (raw) {
    try {
      const url = new URL(raw.includes('://') ? raw : `mqtt://${raw}`);
      const tls = url.protocol === 'mqtts:' || url.protocol === 'ssl:' || url.protocol === 'tls:';
      if (url.hostname) return { mqttBroker: url.hostname, mqttPort: Number(url.port) || (tls ? 8883 : envPort) };
    } catch { /* not a URL: use the host settings below */ }
  }
  return { mqttBroker: env.MQTT_BROKER_HOST || env.BACKEND_HOST || 'localhost', mqttPort: envPort };
}

/** Valid, unexpired pair code → its user id (does not consume it). */
async function pairCodeOwner(pairCode: unknown): Promise<string | null> {
  return (await lookupPairCode(pairCode))?.userId ?? null;
}

/**
 * POST /api/devices/register — called by ESP32 firmware on first boot (no user auth, rate-limited).
 *
 * Security (C3):
 *  - The platform's shared MQTT_USERNAME / MQTT_PASSWORD are NEVER returned. Devices log in to the
 *    local broker with their own identity: client ID = username = deviceId, password = apiKey.
 *  - A NEW device receives its apiKey exactly once (201).
 *  - An EXISTING MAC never receives the stored apiKey. Updating it (firmware/IP, pairing) requires
 *    proving the key with the X-API-Key header; otherwise 409 ALREADY_REGISTERED. Firmware that
 *    already stores deviceId/apiKey does not call this endpoint again.
 *  - A pair code assigns an owner only to a device that has none.
 */
export const registerDevice = async (req: Request, res: Response) => {
  try {
    const { mac, firmwareVersion, ip, relayCount = 8, inputCount = 7, pairCode } = req.body ?? {};
    const canonical = normalizeMac(mac);
    if (!canonical) {
      return res.status(400).json({ error: 'A valid MAC address (12 hex digits) is required', code: 'VALIDATION_ERROR' });
    }
    const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined);
    const count = (v: unknown, dflt: number) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 64 ? (v as number) : dflt);
    const endpoint = brokerEndpoint();

    const existing = await Device.findOne({ macAddress: { $in: macVariants(canonical) } }).select('+apiKey');

    if (existing) {
      if (!(await keyMatches(existing._id, req.header('X-API-Key'), existing.apiKey))) {
        // Unauthenticated caller: no user to attribute an ActivityLog entry to. Logged without the MAC.
        console.warn(`[Devices] Registration refused for existing device ${existing._id}: credentials not proven`);
        return res.status(409).json({
          error: 'Device already registered',
          message: 'This hardware is already registered. Its stored credentials are not returned. Use the device\'s saved API key, or ask the owner to delete and re-add it.',
          code: 'ALREADY_REGISTERED',
        });
      }
      const $set: Record<string, unknown> = { lastSeen: new Date(), mqttTopic: `devices/${existing._id}` };
      const fw = str(firmwareVersion, 32);
      const ipAddr = str(ip, 45);
      if (fw) $set.firmwareVersion = fw;
      if (ipAddr) $set.ipAddress = ipAddr;
      await Device.updateOne({ _id: existing._id }, { $set });
      // Pairing assigns an owner only while the device has none (atomic).
      const newOwner = await pairCodeOwner(pairCode);
      if (newOwner && !existing.owner) {
        const r: any = await Device.updateOne(
          { _id: existing._id, owner: { $exists: false } },
          { $set: { owner: new mongoose.Types.ObjectId(newOwner) } },
        );
        if (r?.matchedCount ?? r?.n) await consumePairCode(pairCode);
      }
      return res.json({ deviceId: existing._id, ...endpoint });
    }

    // New device — owner from a valid pair code (single use).
    const ownerId = await pairCodeOwner(pairCode);
    const { key: plainApiKey, stored: storedApiKey } = generateApiKey();   // only the hash is stored (M4)
    const newId = new mongoose.Types.ObjectId();
    const device = await Device.create({
      _id:             newId,
      name:            `ESP32-${canonical.replace(/:/g, '').slice(-6)}`,
      type:            'sensor',
      mqttTopic:       `devices/${newId}`,
      ...(ownerId ? { owner: new mongoose.Types.ObjectId(ownerId) } : {}),
      macAddress:      canonical,
      apiKey:          storedApiKey,
      firmwareVersion: str(firmwareVersion, 32) || '',
      ipAddress:       str(ip, 45) || '',
      relayCount:      count(relayCount, 8),
      inputCount:      count(inputCount, 7),
      status:          'offline',
    });
    if (ownerId) await consumePairCode(pairCode);

    // The apiKey is returned ONCE, here. It is the device's MQTT password on the local broker.
    return res.status(201).json({ deviceId: device._id, apiKey: plainApiKey, ...endpoint });
  } catch (error) {
    console.error('Error registering device:', error);
    res.status(500).json({ error: 'Error registering device' });
  }
};

/**
 * POST /api/devices/claim — claim an UNOWNED registered device (C1).
 * Body: { pairCode, mac }. The pair code must belong to the caller and be unexpired; the device is
 * matched only by its hardware MAC (never by name). Devices owned by someone else → 409.
 * Every attempt is recorded in the ActivityLog.
 */
export const claimDevice = async (req: Request, res: Response) => {
  const { mac, pairCode } = req.body ?? {};
  const audit = (action: string, details: Record<string, unknown>, device?: any) =>
    void logActivity(req.user, action, 'devices', device?.name, device ? String(device._id) : undefined, details);
  try {
    const canonical = normalizeMac(mac);
    if (!pairCode || !canonical) {
      audit('DEVICE_CLAIM_REJECTED', { reason: 'invalid_request' });
      return res.status(400).json({ error: 'pairCode and a valid MAC address are required', code: 'VALIDATION_ERROR' });
    }

    const code = String(pairCode).toUpperCase();
    const entry = await lookupPairCode(code);
    if (!entry) {
      audit('DEVICE_CLAIM_REJECTED', { reason: 'invalid_pair_code' });
      return res.status(400).json({ error: 'Invalid or expired pair code. Go back and generate a new one.', code: 'INVALID_PAIR_CODE' });
    }
    if (entry.userId !== req.user._id.toString()) {
      audit('DEVICE_CLAIM_REJECTED', { reason: 'pair_code_not_owned' });
      return res.status(403).json({ error: 'Pair code does not belong to your account', code: 'FORBIDDEN' });
    }

    const device = await Device.findOne({ macAddress: { $in: macVariants(canonical) } });
    if (!device) {
      audit('DEVICE_CLAIM_REJECTED', { reason: 'not_found' });
      return res.status(404).json({ error: 'Device not found. Make sure it has connected to WiFi and registered at least once.', code: 'NOT_FOUND' });
    }

    if (device.owner) {
      if (String(device.owner) === req.user._id.toString()) {
        return res.json(device); // already yours — idempotent, pair code kept
      }
      audit('DEVICE_CLAIM_REJECTED', { reason: 'already_owned' }, device);
      return res.status(409).json({ error: 'This device is already owned by another account.', code: 'ALREADY_OWNED' });
    }

    // Atomic: only succeeds while the device is still unowned.
    const claimed = await Device.findOneAndUpdate(
      { _id: device._id, owner: { $exists: false } },
      { $set: { owner: new mongoose.Types.ObjectId(entry.userId) } },
      { returnDocument: 'after' },
    );
    if (!claimed) {
      audit('DEVICE_CLAIM_REJECTED', { reason: 'already_owned' }, device);
      return res.status(409).json({ error: 'This device is already owned by another account.', code: 'ALREADY_OWNED' });
    }
    await consumePairCode(code);
    audit('DEVICE_CLAIMED', { mac: canonical }, claimed);
    res.json(claimed);
  } catch (error) {
    console.error('Error claiming device:', error);
    res.status(500).json({ error: 'Error claiming device' });
  }
};

// GET /api/devices/:id/history
export const getDeviceHistory = async (req: Request, res: Response) => {
  try {
    const device = await Device.findOne({ _id: req.params.id, owner: req.user._id });
    if (!device) return res.status(404).json({ error: 'Device not found' });

    const { from, to, limit = '500', field } = req.query as Record<string, string>;

    const filter: Record<string, unknown> = { deviceId: device._id };
    if (from || to) {
      filter.timestamp = {};
      if (from) (filter.timestamp as Record<string, unknown>).$gte = new Date(from);
      if (to)   (filter.timestamp as Record<string, unknown>).$lte = new Date(to);
    }

    const projection = field ? { timestamp: 1, [field]: 1 } : undefined;
    const rows = await DeviceData.find(filter, projection)
      .sort({ timestamp: -1 })
      .limit(Math.min(Number(limit), 5000));

    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: 'Error fetching device history' });
  }
};

// GET /api/devices/:id/history/export
export const exportDeviceHistory = async (req: Request, res: Response) => {
  try {
    const device = await Device.findOne({ _id: req.params.id, owner: req.user._id });
    if (!device) return res.status(404).json({ error: 'Device not found' });

    const rows = await DeviceData.find({ deviceId: device._id }).sort({ timestamp: 1 });

    const header = 'timestamp,pressure,setpoint,rssi,relays,inputs\n';
    const csv = rows.map(r => [
      r.timestamp.toISOString(),
      r.pressure,
      r.setpoint,
      r.rssi,
      r.relays.join(';'),
      r.inputs.join(';'),
    ].join(',')).join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="device-${device._id}-history.csv"`);
    res.send(header + csv);
  } catch (error) {
    res.status(500).json({ error: 'Error exporting device history' });
  }
};

import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { NetworkDevice } from '../models/NetworkDevice';
import { hasControllerAdminRole } from '../middleware/controllerAccess';
import { removeControllerDevice } from './controllerDeviceController';
import { logActivity } from '../utils/logActivity';
import { userHasModule } from '../middleware/modulePermission';
import { ownerListParams, setListHeaders } from '../utils/queryParams';

/**
 * 4G controllers are network devices too, but they belong to SCADA › 4G Controllers: a user without
 * the scada.controllers module does not see, count, edit or delete them through these routes
 * (audit P2-2). Returns the extra filter for the user's queries.
 */
export async function controllerVisibilityFilter(user: unknown): Promise<Record<string, unknown>> {
  return (await userHasModule(user as any, 'scada.controllers')) ? {} : { 'controller.controllerId': { $exists: false } };
}

/**
 * GET /api/network-devices
 * List network devices for the authenticated user.
 * Query params: protocol, status
 */
export const getNetworkDevices = async (req: Request, res: Response) => {
  try {
    const filter: Record<string, unknown> = { owner: req.user._id, ...(await controllerVisibilityFilter(req.user)) };
    // Plain strings only: an object (?status[$ne]=x) must not become a query operator.
    if (typeof req.query.protocol === 'string') filter.protocol = req.query.protocol;
    if (typeof req.query.status === 'string') filter.status = req.query.status;

    // Capped and pageable (L-06): ?page=&limit=, totals in X-Total-Count / X-Page / X-Limit.
    const { page, limit, skip } = ownerListParams(req.query);
    const [devices, total] = await Promise.all([
      NetworkDevice.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      NetworkDevice.countDocuments(filter),
    ]);
    setListHeaders(res, total, page, limit);
    res.json(devices);
  } catch (error) {
    console.error('Error fetching network devices:', error);
    res.status(500).json({ error: 'Failed to fetch network devices' });
  }
};

/**
 * GET /api/network-devices/stats
 * Aggregate device counts by protocol and total online count.
 */
export const getNetworkDeviceStats = async (req: Request, res: Response) => {
  try {
    const ownerId = new mongoose.Types.ObjectId(req.user._id);

    const results = await NetworkDevice.aggregate([
      { $match: { owner: ownerId, ...(await controllerVisibilityFilter(req.user)) } },
      {
        $group: {
          _id: '$protocol',
          count: { $sum: 1 },
          online: {
            $sum: { $cond: [{ $eq: ['$status', 'online'] }, 1, 0] },
          },
        },
      },
    ]);

    const stats = { lorawan: 0, wifi: 0, bluetooth: 0, gsm: 0, online: 0 };
    for (const r of results) {
      const key = r._id as keyof typeof stats;
      if (key in stats) {
        stats[key] = r.count;
      }
      stats.online += r.online;
    }

    res.json(stats);
  } catch (error) {
    console.error('Error fetching network device stats:', error);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
};

/**
 * GET /api/network-devices/:id
 * Get a single network device.
 */
export const getNetworkDevice = async (req: Request, res: Response) => {
  try {
    const device = await NetworkDevice.findOne({
      _id: req.params.id,
      owner: req.user._id,
      ...(await controllerVisibilityFilter(req.user)),
    });
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }
    res.json(device);
  } catch (error) {
    console.error('Error fetching network device:', error);
    res.status(500).json({ error: 'Failed to fetch device' });
  }
};

/**
 * POST /api/network-devices
 * Create a new network device.
 */
export const createNetworkDevice = async (req: Request, res: Response) => {
  try {
    const { name, description, protocol, tags, mqttDeviceId, lorawan, wifi, bluetooth, gsm } = req.body;

    // NOTE: `controller` is deliberately NOT accepted here. 4G controllers can only be
    // created through POST /api/controllers, which generates their identity server-side.
    const device = new NetworkDevice({
      name,
      description,
      protocol,
      tags: tags || [],
      owner: req.user._id,
      mqttDeviceId,
      lorawan,
      wifi,
      bluetooth,
      gsm,
    });

    await device.save();
    res.status(201).json(device);
  } catch (error) {
    console.error('Error creating network device:', error);
    res.status(500).json({ error: 'Failed to create device' });
  }
};

// ─── Update allowlist ─────────────────────────────────────────────────────────

const PROTOCOLS = ['lorawan', 'wifi', 'bluetooth', 'gsm'] as const;
const STATUSES = ['online', 'offline', 'error', 'provisioning'] as const;
const CONTROLLER_GSM_FIELDS = ['imei', 'iccid', 'apn', 'networkType'] as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Build a safe $set for PUT /api/network-devices/:id from an untrusted body.
 *
 * Never writable: owner, _id, controller (identity, credentials, telemetry), lastSeen,
 * signalStrength, timestamps and any unknown field.
 * 4G controllers additionally cannot change protocol, status or mqttDeviceId (their status
 * is backend-derived and their topic identity is the immutable controllerId). Those fields
 * are ignored rather than rejected, because the generic edit modal always sends them.
 */
export function buildNetworkDeviceUpdate(
  body: unknown,
  isController: boolean
): { set: Record<string, unknown>; ignored: string[] } | { error: string } {
  if (!isPlainObject(body)) return { error: 'Request body must be an object' };
  const set: Record<string, unknown> = {};
  const ignored: string[] = [];

  for (const [key, value] of Object.entries(body)) {
    switch (key) {
      case 'name':
        if (typeof value !== 'string' || !value.trim()) return { error: 'name must be a non-empty string' };
        set.name = value.trim().slice(0, 120);
        break;
      case 'description':
        if (value !== null && value !== undefined && typeof value !== 'string') return { error: 'description must be a string' };
        set.description = typeof value === 'string' ? value.trim().slice(0, 500) : undefined;
        break;
      case 'tags':
        if (!Array.isArray(value) || value.some((t) => typeof t !== 'string')) return { error: 'tags must be an array of strings' };
        set.tags = (value as string[]).map((t) => t.trim()).filter(Boolean).slice(0, 20);
        break;
      case 'protocol':
        if (isController) { if (value !== 'gsm') ignored.push(key); break; }
        if (!(PROTOCOLS as readonly unknown[]).includes(value)) return { error: 'invalid protocol' };
        set.protocol = value;
        break;
      case 'status':
        if (isController) { ignored.push(key); break; }
        if (!(STATUSES as readonly unknown[]).includes(value)) return { error: 'invalid status' };
        set.status = value;
        break;
      case 'mqttDeviceId':
        if (isController) { ignored.push(key); break; }
        if (value !== null && value !== undefined && typeof value !== 'string') return { error: 'mqttDeviceId must be a string' };
        set.mqttDeviceId = typeof value === 'string' ? value.trim().slice(0, 64) : undefined;
        break;
      case 'lorawan': case 'wifi': case 'bluetooth': case 'gsm': {
        if (!isPlainObject(value)) return { error: `${key} must be an object` };
        if (isController) {
          if (key !== 'gsm') { ignored.push(key); break; }
          for (const [field, fv] of Object.entries(value)) {
            if (!(CONTROLLER_GSM_FIELDS as readonly string[]).includes(field)) { ignored.push(`gsm.${field}`); continue; }
            if (fv !== undefined && fv !== null && typeof fv !== 'string') return { error: `gsm.${field} must be a string` };
            set[`gsm.${field}`] = typeof fv === 'string' ? fv.trim().slice(0, 64) : undefined;
          }
          break;
        }
        set[key] = value; // ordinary devices: whole protocol section, schema-validated
        break;
      }
      default:
        // owner, _id, controller, lastSeen, signalStrength, createdAt, updatedAt, __v, unknown keys
        ignored.push(key);
    }
  }
  return { set, ignored };
}

/**
 * PUT /api/network-devices/:id
 * Update the editable fields of a network device (allowlist — see buildNetworkDeviceUpdate).
 */
export const updateNetworkDevice = async (req: Request, res: Response) => {
  try {
    const existing = await NetworkDevice.findOne({ _id: req.params.id, owner: req.user._id, ...(await controllerVisibilityFilter(req.user)) });
    if (!existing) {
      return res.status(404).json({ error: 'Device not found' });
    }
    const isController = !!existing.controller?.controllerId;
    const built = buildNetworkDeviceUpdate(req.body, isController);
    if ('error' in built) return res.status(400).json({ error: built.error, code: 'VALIDATION_ERROR' });

    // A 4G controller's IMEI is a validated registration identity (15 digits + Luhn, unique
    // among controllers, control role + project rules). It may only change through
    // PATCH /api/controllers/:id. The generic edit modal resends the current value, so an
    // unchanged IMEI is accepted (and simply not written).
    if (isController && 'gsm.imei' in built.set) {
      const next = (built.set['gsm.imei'] as string | undefined) || undefined;
      const current = existing.gsm?.imei?.trim() || undefined;
      if (next !== current) {
        return res.status(400).json({
          error: 'The IMEI of a 4G controller can only be changed through controller registration (4G Controllers → Registry → Edit).',
          code: 'IMEI_CHANGE_NOT_ALLOWED',
        });
      }
      delete built.set['gsm.imei'];
    }

    const device = await NetworkDevice.findOneAndUpdate(
      { _id: existing._id, owner: req.user._id },
      { $set: built.set },
      { returnDocument: 'after', runValidators: true }
    );
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }
    if (built.ignored.length) res.set('X-Ignored-Fields', built.ignored.join(','));
    res.json(device);
  } catch (error) {
    console.error('Error updating network device:', error);
    res.status(500).json({ error: 'Failed to update device' });
  }
};

/**
 * DELETE /api/network-devices/:id
 * Delete a network device. Deleting a 4G controller additionally requires a control role,
 * cancels its open commands and removes sockets from its room.
 */
export const deleteNetworkDevice = async (req: Request, res: Response) => {
  try {
    const existing = await NetworkDevice.findOne({ _id: req.params.id, owner: req.user._id, ...(await controllerVisibilityFilter(req.user)) });
    if (!existing) {
      return res.status(404).json({ error: 'Device not found' });
    }
    // 4G controllers: same rule and cleanup as DELETE /api/controllers/:id (admin roles only).
    if (existing.controller?.controllerId) {
      if (!hasControllerAdminRole(req.user.role)) {
        void logActivity(req.user, 'CONTROLLER_ACCESS_DENIED', 'controllers', existing.name, String(existing._id), {
          action: 'delete', reason: 'role_not_permitted',
        });
        return res.status(403).json({
          error: 'Insufficient permissions',
          message: 'Only administrators can delete 4G controllers',
          code: 'FORBIDDEN',
        });
      }
      const removal = await removeControllerDevice(existing, req.user, req.app);
      return res.json({ message: 'Device deleted successfully', ...removal });
    }

    await NetworkDevice.deleteOne({ _id: existing._id, owner: req.user._id });
    res.json({ message: 'Device deleted successfully' });
  } catch (error) {
    console.error('Error deleting network device:', error);
    res.status(500).json({ error: 'Failed to delete device' });
  }
};

/**
 * PATCH /api/network-devices/:id/status
 * Update only the status of a network device.
 */
export const updateNetworkDeviceStatus = async (req: Request, res: Response) => {
  try {
    const { status } = req.body ?? {};
    if (!(STATUSES as readonly unknown[]).includes(status)) {
      return res.status(400).json({ error: 'invalid status', code: 'VALIDATION_ERROR' });
    }
    const existing = await NetworkDevice.findOne({ _id: req.params.id, owner: req.user._id, ...(await controllerVisibilityFilter(req.user)) }, { controller: 1 });
    if (!existing) {
      return res.status(404).json({ error: 'Device not found' });
    }
    if (existing.controller?.controllerId) {
      return res.status(409).json({
        error: 'Status is managed by the backend for 4G controllers',
        code: 'CONTROLLER_STATUS_MANAGED',
      });
    }
    const device = await NetworkDevice.findOneAndUpdate(
      { _id: req.params.id, owner: req.user._id },
      { $set: { status, lastSeen: status === 'online' ? new Date() : undefined } },
      { returnDocument: 'after', runValidators: true }
    );
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }
    res.json(device);
  } catch (error) {
    console.error('Error updating network device status:', error);
    res.status(500).json({ error: 'Failed to update status' });
  }
};

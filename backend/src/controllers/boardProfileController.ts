/**
 * /api/board-profiles — versioned board profiles / pinout library (Fleet commissioning). Each
 * profile names an MCU and a 4G module from the 10 × 10 catalog (services/hardwareCatalog.ts);
 * pins are validated with that MCU's rules.
 *
 * Read: any authenticated user. Create / update / clone / delete: super_admin, admin, engineer
 * (route-level). Every write is audited (module `board_profiles`) with before/after snapshots.
 * Pins are validated (services/boardProfiles.ts) and the pinoutHash is always server-computed.
 * Once a controller references a revision its pins are frozen: 409 PROFILE_IN_USE_CLONE_REQUIRED
 * — clone it to a new hardwareRevision instead. Deleting a referenced profile is refused (409).
 */
import { Request, Response } from 'express';
import mongoose, { Types } from 'mongoose';
import { z } from 'zod';
import { BoardProfile } from '../models/BoardProfile';
import { NetworkDevice } from '../models/NetworkDevice';
import { ProvisioningToken } from '../models/ProvisioningToken';
import {
  AVR_REFERENCE_PROFILE, BoardPins, DEFAULT_PROFILE, HW_REVISION_REGEX, PROFILE_CODE_REGEX, canonicalPins, pinoutHash, validatePins,
} from '../services/boardProfiles';
import { DEFAULT_MCU, DEFAULT_MODEM, MCU_IDS, MODEM_IDS, mcuSpec } from '../services/hardwareCatalog';
import { auditSnapshot } from '../utils/auditSanitize';
import { logActivity } from '../utils/logActivity';

const gpio = z.number().int();
const optGpio = z.union([z.null(), gpio]).optional();
const pinsSchema = z.object({
  di: z.array(z.object({ channel: z.string().max(8), gpio, activeLow: z.boolean().optional(), pullup: z.boolean().optional(), pulldown: z.boolean().optional() }).strict()).max(16),
  do: z.array(z.object({ channel: z.string().max(8), gpio, activeLow: z.boolean().optional() }).strict()).max(16),
  ai: z.array(z.object({ channel: z.string().max(8), gpio }).strict()).max(8),
  ao: z.array(z.object({ channel: z.string().max(8), gpio }).strict()).max(2),
  modem: z.object({ rxGpio: gpio, txGpio: gpio, pwrKeyGpio: optGpio, statusGpio: optGpio }).strict(),
}).strict();

const revision = z.string().trim().regex(HW_REVISION_REGEX, 'Hardware revision like v1.0 or v2.1');
const text = (max: number) => z.string().trim().max(max);
const createSchema = z.object({
  code: z.string().trim().transform((v) => v.toUpperCase()).pipe(z.string().regex(PROFILE_CODE_REGEX, 'Code: 2–40 of A–Z, 0–9, _ (e.g. SPACEIOT_4G_IO)')),
  hardwareRevision: revision,
  name: text(120).min(1, 'Name is required'),
  mcu: z.enum(MCU_IDS).optional(),
  modem: z.enum(MODEM_IDS).optional(),
  description: text(500).optional(),
  status: z.enum(['active', 'archived']).optional(),
  isDefault: z.boolean().optional(),
  pins: pinsSchema,
}).strict();
const updateSchema = z.object({
  name: text(120).min(1).optional(),
  mcu: z.enum(MCU_IDS).optional(),
  modem: z.enum(MODEM_IDS).optional(),
  description: text(500).optional(),
  status: z.enum(['active', 'archived']).optional(),
  isDefault: z.boolean().optional(),
  pins: pinsSchema.optional(),
}).strict().refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'No changes supplied' });
const cloneSchema = z.object({
  hardwareRevision: revision,
  name: text(120).min(1).optional(),
  description: text(500).optional(),
  mcu: z.enum(MCU_IDS).optional(),
  modem: z.enum(MODEM_IDS).optional(),
  pins: pinsSchema.optional(),
}).strict();

const AUDIT = ['code', 'hardwareRevision', 'name', 'mcu', 'modem', 'description', 'status', 'isDefault', 'pinoutHash', 'pins'] as const;
const bad = (res: Response, err: z.ZodError) => {
  const i = err.issues[0];
  return res.status(400).json({ error: 'Invalid request', message: i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request', code: 'VALIDATION_ERROR' });
};
const pinFailure = (res: Response, v: ReturnType<typeof validatePins>) =>
  res.status(400).json({ error: 'Invalid pin map', message: v.errors[0]?.message ?? 'Invalid pin map', code: 'PIN_VALIDATION_FAILED', errors: v.errors, warnings: v.warnings });

/** Strip undefined/null optional fields so the stored map and the hash agree. */
function cleanPins(p: z.infer<typeof pinsSchema>): BoardPins {
  const o = <T extends object>(x: T) => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined && v !== null && v !== false)) as T;
  return { di: p.di.map(o), do: p.do.map(o), ai: p.ai.map(o), ao: p.ao.map(o), modem: o(p.modem) } as BoardPins;
}

export const publicProfile = (p: any, controllers?: number) => {
  const pins = p.pins ? JSON.parse(JSON.stringify(p.pins)) : null;
  return {
    id: String(p._id), code: p.code, hardwareRevision: p.hardwareRevision, name: p.name, mcu: p.mcu ?? DEFAULT_MCU, modem: p.modem ?? DEFAULT_MODEM,
    // No Wi-Fi MAC (AVR, STM32, RP2040, RA4M1): controllers bootstrap with IMEI + ICCID.
    hasWifiMac: mcuSpec(p.mcu ?? DEFAULT_MCU).hasWifiMac,
    description: p.description ?? null, status: p.status ?? 'active', isDefault: !!p.isDefault, pinoutHash: p.pinoutHash, pins,
    clonedFrom: p.clonedFrom ? String(p.clonedFrom) : null,
    warnings: pins ? validatePins(pins, p.mcu ?? DEFAULT_MCU).warnings : [],
    ...(controllers !== undefined ? { controllers } : {}),
    createdAt: p.createdAt ?? null, updatedAt: p.updatedAt ?? null,
  };
};

const referenceCount = async (id: Types.ObjectId | string) => (await NetworkDevice.find({ 'controller.boardProfileId': id }).select('_id')).length;
async function loadProfile(id: string): Promise<any | null> {
  return mongoose.isValidObjectId(id) ? BoardProfile.findById(id) : null;
}
async function makeDefault(id: Types.ObjectId | string) {
  await BoardProfile.updateMany({ isDefault: true, _id: { $ne: id } }, { $set: { isDefault: false } });
}

const handler = (name: string, fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
  try { await fn(req, res); } catch (error: any) {
    if (error?.code === 11000) return res.status(409).json({ error: 'Duplicate', message: 'This code and hardware revision already exist.', code: 'DUPLICATE_REVISION' });
    console.error(`${name} error:`, error);
    if (!res.headersSent) res.status(500).json({ error: 'Request failed' });
  }
};

export const listBoardProfiles = handler('listBoardProfiles', async (req, res) => {
  const filter: Record<string, unknown> = {};
  if (req.query.status === 'active' || req.query.status === 'archived') filter.status = req.query.status;
  const rows = await BoardProfile.find(filter).sort({ code: 1, hardwareRevision: 1 }) as any[];
  const ids = rows.map((r) => String(r._id));
  const refs = ids.length ? await NetworkDevice.find({ 'controller.boardProfileId': { $in: ids } }).select('controller.boardProfileId') as any[] : [];
  const counts = new Map<string, number>();
  for (const d of refs) { const k = String(d.controller?.boardProfileId); counts.set(k, (counts.get(k) ?? 0) + 1); }
  res.json({ profiles: rows.map((r) => publicProfile(r, counts.get(String(r._id)) ?? 0)) });
});

export const getBoardProfile = handler('getBoardProfile', async (req, res) => {
  const p = await loadProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'Board profile not found', code: 'NOT_FOUND' });
  res.json({ profile: publicProfile(p, await referenceCount(p._id)) });
});

export const createBoardProfile = handler('createBoardProfile', async (req, res) => {
  const parsed = createSchema.safeParse(req.body ?? {});
  if (!parsed.success) return bad(res, parsed.error);
  const b = parsed.data;
  const pins = cleanPins(b.pins);
  const mcu = b.mcu ?? DEFAULT_MCU;
  const v = validatePins(pins, mcu);
  if (v.errors.length) return pinFailure(res, v);
  if (await BoardProfile.findOne({ code: b.code, hardwareRevision: b.hardwareRevision })) {
    return res.status(409).json({ error: 'Duplicate', message: `${b.code} ${b.hardwareRevision} already exists. Use a new hardware revision.`, code: 'DUPLICATE_REVISION' });
  }
  const p: any = await BoardProfile.create({
    code: b.code, hardwareRevision: b.hardwareRevision, name: b.name, mcu, modem: b.modem ?? DEFAULT_MODEM, description: b.description, status: b.status ?? 'active',
    isDefault: !!b.isDefault && b.status !== 'archived', pins, pinoutHash: pinoutHash(pins), createdBy: req.user._id,
  });
  if (p.isDefault) await makeDefault(p._id);
  void logActivity(req.user, 'BOARD_PROFILE_CREATED', 'board_profiles', `${p.code} ${p.hardwareRevision}`, String(p._id), { pinoutHash: p.pinoutHash, mcu: p.mcu, modem: p.modem }, { after: auditSnapshot(p, AUDIT) });
  res.status(201).json({ profile: publicProfile(p, 0) });
});

export const updateBoardProfile = handler('updateBoardProfile', async (req, res) => {
  const parsed = updateSchema.safeParse(req.body ?? {});
  if (!parsed.success) return bad(res, parsed.error);
  const p = await loadProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'Board profile not found', code: 'NOT_FOUND' });
  const b = parsed.data;
  const before = auditSnapshot(p, AUDIT);
  const $set: Record<string, unknown> = {};
  const currentPins = JSON.parse(JSON.stringify(p.pins)) as BoardPins;
  const pins = b.pins ? cleanPins(b.pins) : currentPins;
  const mcu = b.mcu ?? p.mcu ?? DEFAULT_MCU;
  const modem = b.modem ?? p.modem ?? DEFAULT_MODEM;
  const pinsChanged = canonicalPins(pins) !== canonicalPins(currentPins);
  const hardwareChanged = pinsChanged || mcu !== (p.mcu ?? DEFAULT_MCU) || modem !== (p.modem ?? DEFAULT_MODEM);
  if (hardwareChanged) {
    // The MCU, the 4G module and the pins are what the firmware is built for: frozen once in use.
    const refs = await referenceCount(p._id);
    if (refs > 0) {
      return res.status(409).json({
        error: 'Profile in use', code: 'PROFILE_IN_USE_CLONE_REQUIRED', controllers: refs,
        message: `${p.code} ${p.hardwareRevision} is used by ${refs} controller${refs === 1 ? '' : 's'}; its MCU, 4G module and pins cannot change. Clone it to a new hardware revision instead.`,
      });
    }
    const v = validatePins(pins, mcu);
    if (v.errors.length) return pinFailure(res, v);
    if (pinsChanged) {
      $set.pins = pins;
      $set.pinoutHash = pinoutHash(pins);
    }
    if (mcu !== (p.mcu ?? DEFAULT_MCU)) $set.mcu = mcu;
    if (modem !== (p.modem ?? DEFAULT_MODEM)) $set.modem = modem;
  }
  if (b.name !== undefined) $set.name = b.name;
  if (b.description !== undefined) $set.description = b.description;
  if (b.status !== undefined) $set.status = b.status;
  const archived = (b.status ?? p.status) === 'archived';
  if (b.isDefault === true && archived) {
    return res.status(400).json({ error: 'Invalid request', message: 'An archived profile cannot be the default.', code: 'VALIDATION_ERROR' });
  }
  if (b.isDefault !== undefined) $set.isDefault = b.isDefault;
  if (archived) $set.isDefault = false;
  if (Object.keys($set).length) await BoardProfile.updateOne({ _id: p._id }, { $set });
  const updated: any = await BoardProfile.findById(p._id);
  if (updated.isDefault) await makeDefault(updated._id);
  void logActivity(req.user, 'BOARD_PROFILE_UPDATED', 'board_profiles', `${updated.code} ${updated.hardwareRevision}`, String(p._id), { fields: Object.keys($set) },
    { before, after: auditSnapshot(updated, AUDIT) });
  res.json({ profile: publicProfile(updated, await referenceCount(p._id)) });
});

export const cloneBoardProfile = handler('cloneBoardProfile', async (req, res) => {
  const parsed = cloneSchema.safeParse(req.body ?? {});
  if (!parsed.success) return bad(res, parsed.error);
  const src = await loadProfile(req.params.id);
  if (!src) return res.status(404).json({ error: 'Board profile not found', code: 'NOT_FOUND' });
  const b = parsed.data;
  if (await BoardProfile.findOne({ code: src.code, hardwareRevision: b.hardwareRevision })) {
    return res.status(409).json({ error: 'Duplicate', message: `${src.code} ${b.hardwareRevision} already exists.`, code: 'DUPLICATE_REVISION' });
  }
  const pins = b.pins ? cleanPins(b.pins) : (JSON.parse(JSON.stringify(src.pins)) as BoardPins);
  const mcu = b.mcu ?? src.mcu ?? DEFAULT_MCU;
  const modem = b.modem ?? src.modem ?? DEFAULT_MODEM;
  const v = validatePins(pins, mcu);
  if (v.errors.length) return pinFailure(res, v);
  const p: any = await BoardProfile.create({
    code: src.code, hardwareRevision: b.hardwareRevision, name: b.name ?? `${src.name} (${b.hardwareRevision})`, mcu, modem,
    description: b.description ?? src.description, status: 'active', isDefault: false,
    pins, pinoutHash: pinoutHash(pins), clonedFrom: src._id, createdBy: req.user._id,
  });
  void logActivity(req.user, 'BOARD_PROFILE_CLONED', 'board_profiles', `${p.code} ${p.hardwareRevision}`, String(p._id),
    { from: `${src.code} ${src.hardwareRevision}`, fromId: String(src._id), pinsChanged: p.pinoutHash !== src.pinoutHash },
    { before: auditSnapshot(src, AUDIT), after: auditSnapshot(p, AUDIT) });
  res.status(201).json({ profile: publicProfile(p, 0) });
});

export const deleteBoardProfile = handler('deleteBoardProfile', async (req, res) => {
  const p = await loadProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'Board profile not found', code: 'NOT_FOUND' });
  const refs = await referenceCount(p._id);
  const tokens = (await ProvisioningToken.find({ boardProfileId: p._id }).select('_id')).length;
  if (refs || tokens) {
    return res.status(409).json({
      error: 'Profile in use', code: 'PROFILE_IN_USE', controllers: refs, tokens,
      message: `${p.code} ${p.hardwareRevision} is referenced by ${refs} controller(s) and ${tokens} provisioning token(s). Archive it instead.`,
    });
  }
  await BoardProfile.deleteOne({ _id: p._id });
  void logActivity(req.user, 'BOARD_PROFILE_DELETED', 'board_profiles', `${p.code} ${p.hardwareRevision}`, String(p._id), {}, { before: auditSnapshot(p, AUDIT) });
  res.json({ message: 'Board profile deleted', id: String(p._id) });
});

/**
 * Idempotent seed at startup: the firmware's own pin map (SPACEIOT_4G_IO v1.0, ESP32 + EC200U-CN,
 * the default) and the SpaceIoT library's ATmega328P + EC200U-CN reference (SPACEIOT_4G_IO_AVR
 * v1.0, never the default). Returns 'created' when either was added.
 */
export async function ensureDefaultBoardProfile(): Promise<'created' | 'exists'> {
  let created = false;
  for (const [ref, mayBeDefault] of [[DEFAULT_PROFILE, true], [AVR_REFERENCE_PROFILE, false]] as const) {
    const existing = await BoardProfile.findOne({ code: ref.code, hardwareRevision: ref.hardwareRevision });
    if (existing) continue;
    const anyDefault = mayBeDefault ? await BoardProfile.findOne({ isDefault: true }) : true;
    await BoardProfile.create({ ...ref, status: 'active', isDefault: !anyDefault, pinoutHash: pinoutHash(ref.pins) });
    created = true;
  }
  return created ? 'created' : 'exists';
}

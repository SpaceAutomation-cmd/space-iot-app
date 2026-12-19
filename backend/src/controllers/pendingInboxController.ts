/**
 * Plug & Approve — pending devices inbox for 4G controllers.
 *
 * Bootstrap side (recordPendingDevice, called by POST /api/controllers/bootstrap AFTER the batch
 * token was fully validated — valid, unrevoked, unexpired, uses left — and NO controller has the
 * reported IMEI): the device is recorded (or refreshed) as a PendingController. Nothing is issued:
 * no credentials, no token use. The device gets 404 CONTROLLER_PENDING_APPROVAL, which firmware
 * v3.0.0 treats like any 404 (diagnostic 81, retry in ~60 s).
 *
 * Operator side (super_admin / admin / engineer, scoped):
 *   GET  /api/controllers/pending              open entries the caller may see, newest activity first
 *   POST /api/controllers/pending/:id/approve  create an ARMED controller pre-filled with the
 *        reported IMEI / MAC / ICCID / board revision; the device's next retry bootstraps.
 *   POST /api/controllers/pending/:id/reject   ignore the device (audited); it may reappear after
 *        the inbox TTL if it is still calling.
 * Visibility: admins see every entry; engineers see entries whose token is scoped to a project they
 * can see, and entries from tokens they created themselves. Unknown or invisible ids → 404.
 */
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { NetworkDevice } from '../models/NetworkDevice';
import { PendingController, PinoutIssue } from '../models/PendingController';
import { ProvisioningToken } from '../models/ProvisioningToken';
import { BoardProfile } from '../models/BoardProfile';
import { Project } from '../models/Project';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';
import { APN_REGEX } from '../services/boardProfiles';
import {
  ARM_MAX_MIN, AUTO_ARM_DEFAULT_MIN, PENDING_MAX_PER_OWNER, PENDING_MAX_PER_TOKEN, PENDING_TTL_DAYS, derivedAssetId,
} from '../services/provisioning';
import { ASSET_ID_REGEX, CONTROLLER_MODELS, ioForProfile, normalizeAssetId } from '../services/controllerProtocol';
import { generateControllerId } from '../services/controllerCredentials';
import { AssignmentRejection, ResolvedAssignment, resolveAssignment, seesAllProjects, visibleProjectIds } from '../services/hierarchyScope';
import { provisioningInbox } from '../services/provisioningInbox';
import { tokenState } from './provisioningTokenController';
import { logActivity } from '../utils/logActivity';

const LIST_MAX = 500;
const short = (h?: string | null) => (h ? h.slice(0, 12) : null);
const refuse = (res: Response, status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  res.status(status).json({ error: message, message, code, ...extra });
const idOf = (v: unknown) => (v ? String(v) : null);

// ─── Bootstrap side ───────────────────────────────────────────────────────────

export interface PendingReport {
  token: any;
  imei: string;
  /** null: MCU without a Wi-Fi MAC (identified by IMEI + ICCID). */
  mac: string | null;
  iccid: string | null;
  boardProfileCode: string;
  hardwareRevision: string;
  pinoutHash: string;
  firmwareVersion: string | null;
  ip: string | null;
  now: Date;
}

/** Library profile for a reported revision, and why it is not approvable (null = exact active match). */
async function matchProfile(code: string, revision: string, hash: string): Promise<{ profile: any; issue: PinoutIssue | null }> {
  const profile: any = await BoardProfile.findOne({ code: code.toUpperCase(), hardwareRevision: revision });
  const issue: PinoutIssue | null = !profile ? 'PROFILE_UNKNOWN' : profile.status !== 'active' ? 'PROFILE_ARCHIVED' : profile.pinoutHash !== hash ? 'PINOUT_MISMATCH' : null;
  return { profile, issue };
}

const notRegistered = (res: Response) => refuse(res, 404, 'CONTROLLER_NOT_REGISTERED', 'No controller is registered with this IMEI.');

/**
 * Unregistered IMEI with a valid batch token → record it in the Plug & Approve inbox (or refresh
 * it). Never consumes a token use and never issues credentials. Always answers 404 (or 403 when
 * the token is limited to another board revision), so the firmware keeps retrying.
 */
export async function recordPendingDevice(res: Response, r: PendingReport) {
  const { token, imei, now } = r;
  const tokenId = String(token._id);
  const deny = (reason: string) => logActivity({}, 'CONTROLLER_BOOTSTRAP_DENIED', 'provisioning', undefined, undefined, { reason, imei, tokenId });

  const { profile, issue } = await matchProfile(r.boardProfileCode, r.hardwareRevision, r.pinoutHash);
  // A token limited to one board revision never fills the inbox with other hardware.
  if (token.boardProfileId && (!profile || String(profile._id) !== String(token.boardProfileId))) {
    void logActivity({}, 'CONTROLLER_BOOTSTRAP_DENIED', 'provisioning', undefined, undefined, { reason: 'token_scope', scope: ['boardProfile'], imei, tokenId });
    return refuse(res, 403, 'TOKEN_SCOPE_MISMATCH', 'This provisioning token is not valid for this board revision.');
  }

  const existing: any = await PendingController.findOne({ imei });
  // Rejected: ignored (no write, so the entry still expires PENDING_TTL_DAYS after the rejection).
  if (existing?.status === 'REJECTED') { void deny('pending_rejected'); return notRegistered(res); }
  // New, or APPROVED but its controller is gone (deleted since): (re)open — within the flood caps.
  const opening = !existing || existing.status === 'APPROVED';
  if (opening) {
    const [perToken, perOwner] = await Promise.all([
      PendingController.countDocuments({ tokenId: token._id, status: 'PENDING' }),
      PendingController.countDocuments({ tokenOwner: token.createdBy, status: 'PENDING' }),
    ]);
    if (perToken >= Math.min(PENDING_MAX_PER_TOKEN, token.remainingUses ?? 0) || perOwner >= PENDING_MAX_PER_OWNER) {
      void deny('pending_inbox_full');
      return notRegistered(res);
    }
  }

  const reported = {
    macAddress: r.mac, simIccid: r.iccid,
    boardProfileId: issue ? null : profile._id,
    boardProfileCode: r.boardProfileCode.toUpperCase(), hardwareRevision: r.hardwareRevision, pinoutHash: r.pinoutHash,
    pinoutValid: !issue, pinoutIssue: issue,
    firmwareVersion: r.firmwareVersion,
    tokenId: token._id, tokenOwner: token.createdBy,
    tokenScope: { projectId: token.projectId ?? null, plantId: token.plantId ?? null, siteId: token.siteId ?? null },
    lastSeenAt: now, lastIp: r.ip,
  };
  const reopen = { status: 'PENDING' as const, firstSeenAt: now, attemptCount: 1, decidedBy: null, decidedAt: null, rejectReason: null, approvedDeviceId: null };
  if (!existing) {
    try {
      await PendingController.create({ imei, ...reported, ...reopen });
    } catch (err: any) {
      if (err?.code !== 11000) throw err;
      // Same IMEI seen concurrently: the other request created it; refresh instead.
      await PendingController.updateOne({ imei, status: 'PENDING' }, { $set: reported, $inc: { attemptCount: 1 } });
      return pendingResponse(res);
    }
  } else if (opening) {
    await PendingController.updateOne({ _id: existing._id, status: 'APPROVED' }, { $set: { ...reported, ...reopen } });
  } else {
    await PendingController.updateOne({ _id: existing._id, status: 'PENDING' }, { $set: reported, $inc: { attemptCount: 1 } });
  }

  if (opening) {
    void logActivity({}, 'CONTROLLER_PENDING_DETECTED', 'provisioning', imei, undefined, {
      imei, macAddress: r.mac, simIccid: r.iccid, boardProfileCode: reported.boardProfileCode, hardwareRevision: r.hardwareRevision,
      pinoutHash: short(r.pinoutHash), pinoutValid: !issue, pinoutIssue: issue, firmwareVersion: r.firmwareVersion, tokenId,
      reopened: !!existing,
    });
    provisioningInbox.notifyChanged('detected');
  }
  return pendingResponse(res);
}

const pendingResponse = (res: Response) => refuse(res, 404, 'CONTROLLER_PENDING_APPROVAL',
  'This controller is waiting for approval in SpaceIoT (4G Controllers › Pending devices). It retries automatically.');

// ─── Operator side ────────────────────────────────────────────────────────────

/** Entries (optionally filtered) the user may see. Two simple queries instead of $or (test models). */
async function visiblePending(user: any, filter: Record<string, unknown>): Promise<any[]> {
  if (seesAllProjects(user.role)) return PendingController.find(filter).sort({ lastSeenAt: -1 }).limit(LIST_MAX);
  const ids = (await visibleProjectIds(user)) ?? [];
  const [byScope, own] = await Promise.all([
    ids.length ? PendingController.find({ ...filter, 'tokenScope.projectId': { $in: ids } }) : Promise.resolve([] as any[]),
    PendingController.find({ ...filter, tokenOwner: user._id }),
  ]);
  const byId = new Map<string, any>();
  for (const p of [...byScope, ...own] as any[]) byId.set(String(p._id), p);
  return [...byId.values()].sort((a, b) => new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime()).slice(0, LIST_MAX);
}

async function canSeePending(user: any, p: any): Promise<boolean> {
  if (seesAllProjects(user.role) || String(p.tokenOwner) === String(user._id)) return true;
  const projectId = p.tokenScope?.projectId;
  return !!projectId && ((await visibleProjectIds(user)) ?? []).includes(String(projectId));
}

async function loadVisible(req: Request): Promise<any | null> {
  const id = req.params.id;
  if (!mongoose.isValidObjectId(id)) return null;
  const p: any = await PendingController.findById(id);
  return p && (await canSeePending(req.user, p)) ? p : null;
}

async function namesById(model: any, ids: unknown[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  if (!unique.length) return new Map();
  return new Map(((await model.find({ _id: { $in: unique } })) as any[]).map((d) => [String(d._id), String(d.name ?? '')]));
}

/** API view. Board match and token state are evaluated now (a profile may be archived since). */
async function publicPendingList(list: any[]) {
  const [tokens, projects, plants, sites, profiles, macOwners] = await Promise.all([
    ProvisioningToken.find({ _id: { $in: [...new Set(list.map((p) => String(p.tokenId)))] } }),
    namesById(Project, list.map((p) => p.tokenScope?.projectId)),
    namesById(Plant, list.map((p) => p.tokenScope?.plantId)),
    namesById(Site, list.map((p) => p.tokenScope?.siteId)),
    BoardProfile.find({ code: { $in: [...new Set(list.map((p) => p.boardProfileCode))] } }),
    NetworkDevice.find({ 'controller.macAddress': { $in: list.map((p) => p.macAddress).filter(Boolean) } }).select('controller.macAddress'),
  ]);
  const tokenById = new Map((tokens as any[]).map((t) => [String(t._id), t]));
  const takenMacs = new Set((macOwners as any[]).map((d) => d.controller?.macAddress));
  return list.map((p) => {
    const profile = (profiles as any[]).find((b) => b.code === p.boardProfileCode && b.hardwareRevision === p.hardwareRevision) ?? null;
    const issue: PinoutIssue | null = !profile ? 'PROFILE_UNKNOWN' : profile.status !== 'active' ? 'PROFILE_ARCHIVED' : profile.pinoutHash !== p.pinoutHash ? 'PINOUT_MISMATCH' : null;
    const t = tokenById.get(String(p.tokenId));
    const s = p.tokenScope ?? {};
    return {
      id: String(p._id), status: p.status, imei: p.imei, macAddress: p.macAddress ?? null, simIccid: p.simIccid ?? null,
      macAlreadyRegistered: !!p.macAddress && takenMacs.has(p.macAddress),
      board: {
        code: p.boardProfileCode, hardwareRevision: p.hardwareRevision, pinoutHash: p.pinoutHash,
        valid: !issue, issue, profileId: issue ? null : String(profile._id), profileName: profile?.name ?? null,
        expectedPinoutHash: profile?.pinoutHash ?? null,
      },
      firmwareVersion: p.firmwareVersion ?? null,
      firstSeenAt: p.firstSeenAt, lastSeenAt: p.lastSeenAt, attemptCount: p.attemptCount ?? 1, lastIp: p.lastIp ?? null,
      token: t ? { id: String(t._id), name: t.name, tokenPrefix: t.tokenPrefix, state: tokenState(t) } : { id: idOf(p.tokenId), name: null, tokenPrefix: null, state: 'deleted' },
      scope: {
        projectId: idOf(s.projectId), plantId: idOf(s.plantId), siteId: idOf(s.siteId),
        names: { project: projects.get(String(s.projectId)) ?? null, plant: plants.get(String(s.plantId)) ?? null, site: sites.get(String(s.siteId)) ?? null },
      },
      decidedAt: p.decidedAt ?? null, rejectReason: p.rejectReason ?? null, approvedDeviceId: idOf(p.approvedDeviceId),
    };
  });
}

/** GET /api/controllers/pending — open Plug & Approve entries in the caller's scope. */
export async function listPendingControllers(req: Request, res: Response) {
  try {
    const list = await visiblePending(req.user, { status: 'PENDING' });
    res.set('Cache-Control', 'no-store');
    res.json({
      pending: await publicPendingList(list),
      count: list.length,
      limits: { perToken: PENDING_MAX_PER_TOKEN, perOwner: PENDING_MAX_PER_OWNER, ttlDays: PENDING_TTL_DAYS, defaultArmMinutes: AUTO_ARM_DEFAULT_MIN },
    });
  } catch (error) {
    console.error('listPendingControllers error:', error);
    res.status(500).json({ error: 'Failed to load pending devices' });
  }
}

const blankToUndefined = (v: unknown) => (v === null || (typeof v === 'string' && v.trim() === '') ? undefined : v);
const optionalId = (label: string) => z.preprocess(blankToUndefined,
  z.string().trim().refine((v) => mongoose.isValidObjectId(v), `${label} must be an id from the project list`).optional());
const approveSchema = z.object({
  name: z.string().trim().min(1, 'Controller name is required').max(80),
  controllerId: z.preprocess(blankToUndefined, z.string().trim().transform(normalizeAssetId).pipe(z.string().regex(
    ASSET_ID_REGEX, 'Controller ID must be 2-40 characters: letters, digits, hyphens or underscores, starting with a letter or digit',
  )).optional()),
  projectId: optionalId('projectId'),
  plantId: optionalId('plantId'),
  siteId: optionalId('siteId'),
  apn: z.preprocess(blankToUndefined, z.string().trim().regex(APN_REGEX, 'APN: letters, digits, . - _ (max 63)').optional()),
  armMinutes: z.number().int().min(1).max(ARM_MAX_MIN).optional(),
}).strict();
const rejectSchema = z.object({ reason: z.preprocess(blankToUndefined, z.string().trim().max(300).optional()) }).strict();

const isRejection = (r: ResolvedAssignment | AssignmentRejection): r is AssignmentRejection => 'status' in r;

/**
 * POST /api/controllers/pending/:id/approve { name, controllerId?, projectId?, plantId?, siteId?, apn?, armMinutes? }
 * Location defaults to the batch token's scope and must stay inside it (otherwise the device could
 * never bootstrap with its token). The reported board revision must match an active library profile
 * exactly. The entry is claimed atomically (double clicks / concurrent approvers create one
 * controller); a failed create puts it back to PENDING.
 */
export async function approvePendingController(req: Request, res: Response) {
  try {
    const parsed = approveSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      return refuse(res, 400, 'VALIDATION_ERROR', i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request');
    }
    const b = parsed.data;
    const p = await loadVisible(req);
    if (!p) return refuse(res, 404, 'NOT_FOUND', 'Pending device not found.');
    if (p.status !== 'PENDING') return refuse(res, 409, 'PENDING_ALREADY_DECIDED', `This device was already ${String(p.status).toLowerCase()}.`);

    // The device keeps using the batch token compiled into its config.h.
    const token: any = await ProvisioningToken.findById(p.tokenId);
    const state = token ? tokenState(token) : 'deleted';
    if (state !== 'active') {
      return refuse(res, 409, 'PROVISIONING_TOKEN_UNUSABLE',
        `The batch token this device uses is ${state}, so it could not finish bootstrap. Create a new token and reflash, or register the controller manually.`);
    }

    // PCB revision safety: exact, active library match (same rule as bootstrap).
    const { profile, issue } = await matchProfile(p.boardProfileCode, p.hardwareRevision, p.pinoutHash);
    if (issue) {
      return refuse(res, 409, 'HARDWARE_PROFILE_MISMATCH', issue === 'PROFILE_UNKNOWN'
        ? `Board ${p.boardProfileCode} ${p.hardwareRevision} is not in the pinout library. Add the revision first, or flash the config.h of a known revision.`
        : issue === 'PROFILE_ARCHIVED'
          ? `Board profile ${p.boardProfileCode} ${p.hardwareRevision} is archived.`
          : `The pinout compiled into this device does not match library profile ${p.boardProfileCode} ${p.hardwareRevision}. Flash the config.h for this board revision.`,
        { issue });
    }
    if (token.boardProfileId && String(token.boardProfileId) !== String(profile._id)) {
      return refuse(res, 409, 'TOKEN_SCOPE_MISMATCH', 'The device\'s batch token is limited to another board revision.');
    }

    // Location: defaults to the token scope; must stay inside it.
    const requested = b.projectId || b.plantId || b.siteId
      ? { projectId: b.projectId, plantId: b.plantId, siteId: b.siteId }
      : { projectId: idOf(token.projectId), plantId: idOf(token.plantId), siteId: idOf(token.siteId) };
    const resolved = await resolveAssignment(req.user, requested);
    if (isRejection(resolved)) return refuse(res, resolved.status, resolved.code, resolved.message);
    const outside = [
      token.projectId && String(token.projectId) !== String(resolved.project?._id ?? '') && 'project',
      token.plantId && String(token.plantId) !== String(resolved.plant?._id ?? '') && 'plant',
      token.siteId && String(token.siteId) !== String(resolved.site?._id ?? '') && 'site',
    ].filter(Boolean) as string[];
    if (outside.length) {
      return refuse(res, 409, 'TOKEN_SCOPE_MISMATCH',
        `This device's batch token is limited to a specific ${outside.join(' / ')}. Choose a location inside the token's scope.`, { scope: outside });
    }

    // Identity conflicts (also enforced by unique indexes).
    const assetId = b.controllerId ?? derivedAssetId(p.imei);
    if (await NetworkDevice.findOne({ 'controller.assetId': assetId })) {
      return refuse(res, 409, 'DUPLICATE_CONTROLLER_ID', `Controller ID ${assetId} is already registered. Enter another Controller ID.`);
    }
    if (await NetworkDevice.findOne({ 'gsm.imei': p.imei, 'controller.controllerId': { $exists: true } })) {
      return refuse(res, 409, 'DUPLICATE_IMEI', 'A controller with this IMEI is already registered; the device bootstraps against that record.');
    }
    if (p.macAddress && await NetworkDevice.findOne({ 'controller.macAddress': p.macAddress })) {
      return refuse(res, 409, 'DUPLICATE_MAC', 'Another controller is registered with this MAC address. Reset or delete that controller first.');
    }

    // Claim the entry atomically.
    const now = new Date();
    const claimed: any = await PendingController.findOneAndUpdate(
      { _id: p._id, status: 'PENDING' }, { $set: { status: 'APPROVED', decidedBy: req.user._id, decidedAt: now } }, { returnDocument: 'after' },
    );
    if (!claimed) return refuse(res, 409, 'PENDING_ALREADY_DECIDED', 'This device was approved or rejected by someone else.');

    const minutes = b.armMinutes ?? AUTO_ARM_DEFAULT_MIN;
    const until = new Date(now.getTime() + minutes * 60_000);
    const model = CONTROLLER_MODELS[0];
    let device: any;
    try {
      device = await NetworkDevice.create({
        name: b.name, protocol: 'gsm', status: 'provisioning', owner: req.user._id, tags: [],
        gsm: { imei: p.imei },
        controller: {
          controllerId: generateControllerId(), model, assetId, io: ioForProfile(profile, model), rejectedTelemetryCount: 0,
          registration: {
            communicationType: '4G', siteName: resolved.site?.name ?? 'Unassigned', registeredBy: req.user._id, registeredAt: now,
            ...(resolved.project ? { projectId: resolved.project._id, project: resolved.project.name } : {}),
            ...(resolved.plant ? { plantId: resolved.plant._id, plantName: resolved.plant.name } : {}),
            ...(resolved.site ? { siteId: resolved.site._id } : {}),
          },
          boardProfileId: profile._id, hardwareRevision: profile.hardwareRevision, expectedPinoutHash: profile.pinoutHash,
          ...(p.macAddress ? { macAddress: p.macAddress } : {}), ...(p.simIccid ? { simIccid: p.simIccid } : {}), ...(b.apn ? { apn: b.apn } : {}),
          provisioningStatus: 'ARMED', provisioningArmedUntil: until, bootstrapCount: 0,
        },
      });
    } catch (err: any) {
      await PendingController.updateOne({ _id: p._id, status: 'APPROVED' }, { $set: { status: 'PENDING' }, $unset: { decidedBy: '', decidedAt: '' } });
      if (err?.code === 11000) return refuse(res, 409, 'DUPLICATE', 'This Controller ID, IMEI or MAC address was registered concurrently.');
      throw err;
    }
    await PendingController.updateOne({ _id: p._id }, { $set: { approvedDeviceId: device._id } });

    void logActivity(req.user, 'CONTROLLER_PENDING_APPROVED', 'controllers', device.name, String(device._id), {
      pendingId: String(p._id), imei: p.imei, macAddress: p.macAddress ?? null, simIccid: p.simIccid ?? null, assetId,
      boardProfile: `${profile.code} ${profile.hardwareRevision}`, pinoutHash: short(profile.pinoutHash),
      armMinutes: minutes, armedUntil: until.toISOString(), tokenId: String(token._id),
      projectId: idOf(resolved.project?._id), plantId: idOf(resolved.plant?._id), siteId: idOf(resolved.site?._id),
    }, { before: { pendingStatus: 'PENDING' }, after: { pendingStatus: 'APPROVED', provisioningStatus: 'ARMED', provisioningArmedUntil: until.toISOString() } });
    provisioningInbox.notifyChanged('approved');

    const json = typeof device.toJSON === 'function' ? device.toJSON() : { ...device };
    if (json.controller) delete json.controller.mqttPasswordHash;
    res.status(201).json({
      controller: json,
      pending: (await publicPendingList([{ ...(claimed.toObject?.() ?? claimed), approvedDeviceId: device._id }]))[0],
      message: 'Approved & armed — the device comes online automatically on its next retry (about a minute).',
    });
  } catch (error) {
    console.error('approvePendingController error:', error);
    res.status(500).json({ error: 'Failed to approve the pending device' });
  }
}

/** POST /api/controllers/pending/:id/reject { reason? } — audited; the device keeps getting 404. */
export async function rejectPendingController(req: Request, res: Response) {
  try {
    const parsed = rejectSchema.safeParse(req.body ?? {});
    if (!parsed.success) return refuse(res, 400, 'VALIDATION_ERROR', 'reason: at most 300 characters');
    const p = await loadVisible(req);
    if (!p) return refuse(res, 404, 'NOT_FOUND', 'Pending device not found.');
    const now = new Date();
    const reason = parsed.data.reason ?? null;
    // lastSeenAt restarts the TTL: the rejection is remembered for PENDING_TTL_DAYS.
    const updated: any = await PendingController.findOneAndUpdate(
      { _id: p._id, status: 'PENDING' },
      { $set: { status: 'REJECTED', decidedBy: req.user._id, decidedAt: now, rejectReason: reason, lastSeenAt: now } }, { returnDocument: 'after' },
    );
    if (!updated) return refuse(res, 409, 'PENDING_ALREADY_DECIDED', `This device was already ${String(p.status).toLowerCase()}.`);
    void logActivity(req.user, 'CONTROLLER_PENDING_REJECTED', 'provisioning', p.imei, String(p._id), {
      imei: p.imei, macAddress: p.macAddress ?? null, simIccid: p.simIccid ?? null, reason, tokenId: String(p.tokenId),
      boardProfileCode: p.boardProfileCode, hardwareRevision: p.hardwareRevision,
    }, { before: { pendingStatus: 'PENDING' }, after: { pendingStatus: 'REJECTED' } });
    provisioningInbox.notifyChanged('rejected');
    res.json({ pending: (await publicPendingList([updated]))[0] });
  } catch (error) {
    console.error('rejectPendingController error:', error);
    res.status(500).json({ error: 'Failed to reject the pending device' });
  }
}

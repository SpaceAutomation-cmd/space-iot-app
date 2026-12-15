/**
 * Fleet commissioning for 4G controllers: zero-touch bootstrap, arming, reset / revoke and bulk
 * CSV import.
 *
 * POST /api/controllers/bootstrap  (device → server, no user session; mounted before CORS/auth)
 *   Header X-Provisioning-Token (scoped batch token) + { imei, macAddress?, iccid?, boardProfileCode,
 *   hardwareRevision, pinoutHash, firmwareVersion? }. macAddress may be omitted only by boards whose
 *   MCU has no Wi-Fi MAC (ATmega328P/2560, STM32, RP2040, RA4M1 — services/hardwareCatalog.ts); they
 *   must then report the SIM ICCID and authenticate by IMEI + ICCID. A stored MAC is still always
 *   required to match. Credentials are issued ONLY when:
 *     1. the token is valid, unrevoked, unexpired, has uses left and its scope covers the controller;
 *     2. the controller is registered with this IMEI, and every stored identifier (MAC, ICCID) matches;
 *     3. the reported board profile + pinoutHash match the controller's expected profile
 *        (409 HARDWARE_PROFILE_MISMATCH otherwise — PCB revisions can never be crossed);
 *     4. the controller is ARMED / REPROVISION_ARMED and the arming window is still open.
 *   A PROVISIONED controller never gets new credentials here: the attempt only sets
 *   recoveryRequestedAt (409 ALREADY_PROVISIONED) so an operator can run Reset Provisioning.
 *   The token use and the controller claim are both atomic; a failed claim refunds the token use.
 *   Only available with the local Aedes broker (external brokers need credentials created there).
 *
 *   Plug & Approve: an UNREGISTERED IMEI with a fully valid token is recorded in the pending inbox
 *   (pendingInboxController.ts) — 404 CONTROLLER_PENDING_APPROVAL, no token use, no credentials.
 *   Trust on first use: a controller registered without MAC / ICCID gets the reported values
 *   captured and locked by its first successful bootstrap (a MAC owned by another controller is
 *   refused BEFORE any token use); from then on they must match like any stored identifier.
 */
import { Request, Response } from 'express';
import { z } from 'zod';
import { NetworkDevice } from '../models/NetworkDevice';
import { ProvisioningToken } from '../models/ProvisioningToken';
import { BoardProfile } from '../models/BoardProfile';
import { Project } from '../models/Project';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';
import { ActivityLog } from '../models/ActivityLog';
import { APN_REGEX, PINOUT_HASH_REGEX, normalizeIccid, normalizeMac } from '../services/boardProfiles';
import { DEFAULT_MCU, mcuSpec } from '../services/hardwareCatalog';
import {
  ARM_DEFAULT_MIN, AUTO_ARM_DEFAULT_MIN, TOKEN_REGEX, armMinutes, effectiveProvisioningStatus, hashProvisioningToken, isArmed, publicMqttEndpoint, sameHash,
} from '../services/provisioning';
import { recordPendingDevice } from './pendingInboxController';
import {
  ASSET_ID_REGEX, CONTROLLER_MODELS, ackTopic, commandTopic, ioConfigForModel, isValidImei, normalizeAssetId, stateTopic,
} from '../services/controllerProtocol';
import { generateControllerId, generateMqttPassword, hashSecret } from '../services/controllerCredentials';
import { controllerService } from '../services/controllerService';
import { canSeeProject } from '../services/hierarchyScope';
import { logActivity } from '../utils/logActivity';

const mqttMode = () => (process.env.MQTT_MODE === 'aws' || process.env.MQTT_MODE === 'cloud' ? process.env.MQTT_MODE : 'local');
const short = (h?: string | null) => (h ? h.slice(0, 12) : null);
const refuse = (res: Response, status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  res.status(status).json({ error: message, message, code, ...extra });

/** Device-side events are attributed to the controller's owner as a system actor (no user session). */
async function deviceLog(device: any, action: string, details: Record<string, unknown>, change?: { before?: unknown; after?: unknown }) {
  try {
    await ActivityLog.create({
      user: device.owner, userName: 'System (provisioning bootstrap)', userEmail: 'system', userRole: 'system',
      action, module: 'controllers', target: device.name, targetId: String(device._id), details,
      ...(change?.before ? { before: change.before } : {}), ...(change?.after ? { after: change.after } : {}),
      timestamp: new Date(),
    });
  } catch (e) { console.error('[Provisioning] activity log error:', e); }
}

// ─── Bootstrap ────────────────────────────────────────────────────────────────

const bootstrapSchema = z.object({
  imei: z.string().trim().max(20),
  // Optional only for MCUs without a Wi-Fi MAC (checked against the board profile below).
  macAddress: z.string().trim().max(24).optional(),
  iccid: z.string().trim().max(24).optional(),
  boardProfileCode: z.string().trim().max(40),
  hardwareRevision: z.string().trim().max(24),
  pinoutHash: z.string().trim().toLowerCase().regex(PINOUT_HASH_REGEX, 'pinoutHash must be 64 hex characters'),
  firmwareVersion: z.string().trim().max(40).regex(/^[A-Za-z0-9._+-]*$/).optional(),
}).strict();

export async function bootstrapController(req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  try {
    if (mqttMode() !== 'local') {
      return refuse(res, 409, 'BOOTSTRAP_REQUIRES_LOCAL_BROKER', 'Zero-touch bootstrap needs the local MQTT broker; external brokers need credentials created on the broker.');
    }
    const parsed = bootstrapSchema.safeParse(req.body ?? {});
    if (!parsed.success) return refuse(res, 400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid request');
    const b = parsed.data;
    const imei = b.imei.replace(/\s/g, '');
    const mac = b.macAddress ? normalizeMac(b.macAddress) : null;
    const iccid = b.iccid ? normalizeIccid(b.iccid) : null;
    if (!isValidImei(imei)) return refuse(res, 400, 'VALIDATION_ERROR', 'imei must be 15 digits with a valid check digit');
    if (b.macAddress && !mac) return refuse(res, 400, 'VALIDATION_ERROR', 'macAddress must be a MAC address');
    if (b.iccid && !iccid) return refuse(res, 400, 'VALIDATION_ERROR', 'iccid must be 18–22 digits');
    // Without a MAC the identity is IMEI + ICCID, so the ICCID is mandatory.
    if (!mac && !iccid) return refuse(res, 400, 'VALIDATION_ERROR', 'macAddress is required (boards without a Wi-Fi MAC must report iccid instead)');

    // 1. Token (looked up by its hash; compared in constant time).
    const raw = req.get('X-Provisioning-Token') ?? '';
    const now = new Date();
    const tokenHash = TOKEN_REGEX.test(raw) ? hashProvisioningToken(raw) : null;
    const token: any = tokenHash ? await ProvisioningToken.findOne({ tokenHash }).select('+tokenHash') : null;
    if (!token || !sameHash(String(token.tokenHash), String(tokenHash)) || token.revokedAt || new Date(token.expiresAt) <= now || (token.remainingUses ?? 0) <= 0) {
      void logActivity({}, 'CONTROLLER_BOOTSTRAP_DENIED', 'provisioning', undefined, undefined, {
        reason: !token ? 'unknown_token' : token.revokedAt ? 'token_revoked' : new Date(token.expiresAt) <= now ? 'token_expired' : 'token_exhausted',
        imei, ...(token ? { tokenId: String(token._id), tokenPrefix: token.tokenPrefix } : {}),
      });
      return refuse(res, 401, 'INVALID_PROVISIONING_TOKEN', 'Provisioning token is invalid, expired, revoked or used up.');
    }

    // 2. Hardware identity. Unregistered → Plug & Approve inbox (nothing issued, no token use).
    const device: any = await NetworkDevice.findOne({ 'gsm.imei': imei, 'controller.controllerId': { $exists: true } });
    // 2a. No MAC reported: only allowed when the board's MCU has no Wi-Fi MAC. The MCU comes from
    //     the controller's board profile, else from the reported code + revision; unknown → refused.
    if (!mac) {
      const profileId = device?.controller?.boardProfileId;
      const known: any = profileId
        ? await BoardProfile.findById(profileId)
        : await BoardProfile.findOne({ code: b.boardProfileCode.toUpperCase(), hardwareRevision: b.hardwareRevision });
      if (!known || mcuSpec(known.mcu ?? DEFAULT_MCU).hasWifiMac) {
        void logActivity({}, 'CONTROLLER_BOOTSTRAP_DENIED', 'provisioning', undefined, undefined, {
          reason: 'mac_required', imei, mcu: known ? (known.mcu ?? DEFAULT_MCU) : null, tokenId: String(token._id),
        });
        return refuse(res, 400, 'MAC_REQUIRED', known
          ? `This board's MCU (${known.mcu ?? DEFAULT_MCU}) has a Wi-Fi MAC; bootstrap must report macAddress.`
          : 'macAddress is required unless the board profile names an MCU without a Wi-Fi MAC.');
      }
    }
    if (!device) {
      return recordPendingDevice(res, {
        token, imei, mac, iccid, boardProfileCode: b.boardProfileCode, hardwareRevision: b.hardwareRevision, pinoutHash: b.pinoutHash,
        firmwareVersion: b.firmwareVersion ?? null, ip: req.ip ?? null, now,
      });
    }
    const c = device.controller;
    const report = { lastReportedFirmwareVersion: b.firmwareVersion ?? undefined, lastReportedPinoutHash: b.pinoutHash };
    const record = async (extra: Record<string, unknown> = {}) => {
      const $set: Record<string, unknown> = { ...extra };
      for (const [k, v] of Object.entries(report)) if (v !== undefined) $set[`controller.${k}`] = v;
      await NetworkDevice.updateOne({ _id: device._id }, { $set });
    };
    const mismatches: string[] = [];
    if (c.macAddress && c.macAddress !== mac) mismatches.push('macAddress');
    if (c.simIccid && c.simIccid !== iccid) mismatches.push('iccid');
    if (mismatches.length) {
      await record();
      await deviceLog(device, 'CONTROLLER_BOOTSTRAP_IDENTITY_MISMATCH', { imei, mismatched: mismatches, reportedMac: mac, tokenId: String(token._id) });
      return refuse(res, 409, 'HARDWARE_IDENTITY_MISMATCH', `Reported ${mismatches.join(' and ')} do not match the registered controller.`, { mismatched: mismatches });
    }

    // 3. Token scope.
    const scopeFails = [
      token.projectId && String(token.projectId) !== String(c.registration?.projectId ?? '') && 'project',
      token.plantId && String(token.plantId) !== String(c.registration?.plantId ?? '') && 'plant',
      token.siteId && String(token.siteId) !== String(c.registration?.siteId ?? '') && 'site',
      token.boardProfileId && String(token.boardProfileId) !== String(c.boardProfileId ?? '') && 'boardProfile',
    ].filter(Boolean);
    if (scopeFails.length) {
      await deviceLog(device, 'CONTROLLER_BOOTSTRAP_DENIED', { reason: 'token_scope', scope: scopeFails, tokenId: String(token._id) });
      return refuse(res, 403, 'TOKEN_SCOPE_MISMATCH', 'This provisioning token is not valid for this controller.');
    }

    // 4. Board profile / pinout (PCB revision safety).
    if (c.boardProfileId || c.expectedPinoutHash) {
      const profile: any = c.boardProfileId ? await BoardProfile.findById(c.boardProfileId) : null;
      const expectedHash = c.expectedPinoutHash ?? profile?.pinoutHash ?? null;
      const wrong = (profile && (profile.code !== b.boardProfileCode.toUpperCase() || profile.hardwareRevision !== b.hardwareRevision))
        || (expectedHash && expectedHash !== b.pinoutHash);
      if (wrong) {
        await record();
        await deviceLog(device, 'CONTROLLER_BOOTSTRAP_PROFILE_MISMATCH', {
          reported: { boardProfileCode: b.boardProfileCode, hardwareRevision: b.hardwareRevision, pinoutHash: short(b.pinoutHash) },
          expected: { boardProfileCode: profile?.code ?? null, hardwareRevision: profile?.hardwareRevision ?? c.hardwareRevision ?? null, pinoutHash: short(expectedHash) },
          tokenId: String(token._id),
        });
        return refuse(res, 409, 'HARDWARE_PROFILE_MISMATCH',
          'The board profile / pinout compiled into this firmware does not match the controller record. Flash the config.h for this board revision.',
          { expected: { boardProfileCode: profile?.code ?? null, hardwareRevision: profile?.hardwareRevision ?? null, pinoutHash: short(expectedHash) } });
      }
    }

    // 5. Lifecycle.
    const status = effectiveProvisioningStatus(c);
    if (status === 'PROVISIONED') {
      await record({ 'controller.recoveryRequestedAt': now });
      await deviceLog(device, 'BOOTSTRAP_RECOVERY_REQUESTED', { imei, tokenId: String(token._id), firmwareVersion: b.firmwareVersion ?? null });
      return refuse(res, 409, 'ALREADY_PROVISIONED',
        'This controller is already provisioned. An operator must run Reset Provisioning before new credentials can be issued.');
    }
    if (!isArmed(c, now.getTime())) {
      await record();
      await deviceLog(device, 'CONTROLLER_BOOTSTRAP_DENIED', { reason: 'not_armed', status, tokenId: String(token._id) });
      return refuse(res, 409, 'PROVISIONING_NOT_ARMED', 'Provisioning is not armed for this controller (or the arming window has closed).');
    }

    // 5b. Trust on first use: identifiers not stored yet are captured by this bootstrap. A MAC that
    //     belongs to another controller is refused here, before any token use.
    const captureMac = !c.macAddress && !!mac;
    const captureIccid = !c.simIccid && !!iccid;
    const identityBefore = { macAddress: c.macAddress ?? null, simIccid: c.simIccid ?? null };
    if (captureMac && await NetworkDevice.findOne({ 'controller.macAddress': mac, _id: { $ne: device._id } })) {
      await record();
      await deviceLog(device, 'CONTROLLER_BOOTSTRAP_IDENTITY_MISMATCH', { imei, reason: 'mac_registered_to_another_controller', reportedMac: mac, tokenId: String(token._id) });
      return refuse(res, 409, 'HARDWARE_IDENTITY_MISMATCH', 'This MAC address is already registered to another controller.',
        { mismatched: ['macAddress'], reason: 'MAC_ALREADY_REGISTERED' });
    }

    // 6. Atomic claim: consume a token use, then claim the armed controller; refund on failure.
    //    Captured identifiers are only written if still empty (so a concurrent edit is never overwritten).
    const password = generateMqttPassword();
    const passwordHash = await hashSecret(password);
    const consumed: any = await ProvisioningToken.findOneAndUpdate(
      { _id: token._id, revokedAt: null, expiresAt: { $gt: now }, remainingUses: { $gt: 0 } },
      { $inc: { remainingUses: -1, usedCount: 1 }, $set: { lastUsedAt: now } }, { returnDocument: 'after' },
    );
    if (!consumed) return refuse(res, 401, 'INVALID_PROVISIONING_TOKEN', 'Provisioning token is invalid, expired, revoked or used up.');
    const refund = () => ProvisioningToken.updateOne({ _id: token._id }, { $inc: { remainingUses: 1, usedCount: -1 } });
    let claimed: any = null;
    try {
      claimed = await NetworkDevice.findOneAndUpdate(
        {
          _id: device._id, 'controller.provisioningStatus': { $in: ['ARMED', 'REPROVISION_ARMED'] }, 'controller.provisioningArmedUntil': { $gt: now },
          ...(captureMac ? { 'controller.macAddress': null } : {}), ...(captureIccid ? { 'controller.simIccid': null } : {}),
        },
        {
          $set: {
            'controller.mqttPasswordHash': passwordHash,
            [c.credentialsIssuedAt ? 'controller.credentialsRotatedAt' : 'controller.credentialsIssuedAt']: now,
            'controller.provisioningStatus': 'PROVISIONED', 'controller.provisionedAt': now,
            'controller.provisioningArmedUntil': null, 'controller.recoveryRequestedAt': null,
            ...(captureMac ? { 'controller.macAddress': mac } : {}),
            ...(captureIccid ? { 'controller.simIccid': iccid } : {}),
            ...(b.firmwareVersion ? { 'controller.lastReportedFirmwareVersion': b.firmwareVersion } : {}),
            'controller.lastReportedPinoutHash': b.pinoutHash,
          },
          $inc: { 'controller.bootstrapCount': 1 },
        },
        { returnDocument: 'after' },
      );
    } catch (err: any) {
      await refund();
      if (err?.code === 11000) {
        return refuse(res, 409, 'HARDWARE_IDENTITY_MISMATCH', 'This MAC address is already registered to another controller.',
          { mismatched: ['macAddress'], reason: 'MAC_ALREADY_REGISTERED' });
      }
      throw err;
    }
    if (!claimed) {
      await refund();
      // Identity written by someone else meanwhile → identity refusal; otherwise the window closed.
      const fresh: any = (captureMac || captureIccid) ? await NetworkDevice.findById(device._id) : null;
      const changed = [
        captureMac && fresh?.controller?.macAddress && fresh.controller.macAddress !== mac && 'macAddress',
        captureIccid && fresh?.controller?.simIccid && fresh.controller.simIccid !== iccid && 'iccid',
      ].filter(Boolean) as string[];
      if (changed.length) {
        return refuse(res, 409, 'HARDWARE_IDENTITY_MISMATCH', `Reported ${changed.join(' and ')} do not match the registered controller.`, { mismatched: changed });
      }
      return refuse(res, 409, 'PROVISIONING_NOT_ARMED', 'Provisioning is not armed for this controller (or the arming window has closed).');
    }
    const captured = [captureMac && 'macAddress', captureIccid && 'simIccid'].filter(Boolean) as string[];
    if (captured.length) {
      await deviceLog(device, 'CONTROLLER_HARDWARE_IDENTITY_CAPTURED', {
        imei, captured, ...(captureMac ? { macAddress: mac } : {}), ...(captureIccid ? { simIccid: iccid } : {}), tokenId: String(token._id),
      }, {
        before: identityBefore,
        after: { macAddress: captureMac ? mac : identityBefore.macAddress, simIccid: captureIccid ? iccid : identityBefore.simIccid },
      });
    }
    await deviceLog(device, 'CONTROLLER_BOOTSTRAPPED', {
      controllerId: c.controllerId, imei, tokenId: String(token._id), tokenPrefix: token.tokenPrefix,
      reprovision: status === 'REPROVISION_ARMED', firmwareVersion: b.firmwareVersion ?? null, pinoutHash: short(b.pinoutHash),
      ...(captured.length ? { captured } : {}),
    }, { before: { provisioningStatus: status }, after: { provisioningStatus: 'PROVISIONED' } });
    const endpoint = publicMqttEndpoint();
    return res.json({
      ctrlId: c.controllerId,
      mqttPassword: password,
      mqttHost: endpoint.host,
      mqttPort: endpoint.port,
      apn: c.apn ?? null,
      topics: { state: stateTopic(c.controllerId), cmd: commandTopic(c.controllerId), ack: ackTopic(c.controllerId) },
    });
  } catch (error: any) {
    if (error?.code === 11000) return refuse(res, 409, 'HARDWARE_IDENTITY_MISMATCH', 'This MAC address is already registered to another controller.');
    console.error('bootstrapController error:', error);
    return refuse(res, 500, 'BOOTSTRAP_FAILED', 'Bootstrap failed');
  }
}

// ─── Arm / reset / revoke (owner + engineering roles; audited) ────────────────

const armSchema = z.object({ minutes: z.number().int().min(1).max(1440).optional() }).strict();
const resetSchema = z.object({
  reason: z.string().trim().min(3, 'Give a reason (shown in the audit log)').max(300),
  macAddress: z.string().trim().max(24).optional(),
  imei: z.string().trim().max(20).optional(),
  simIccid: z.string().trim().max(24).optional(),
  armMinutes: z.number().int().min(1).max(1440).optional(),
}).strict();
const revokeSchema = z.object({ reason: z.string().trim().min(3).max(300) }).strict();

const snapshot = (d: any) => {
  const c = d.controller ?? {};
  return {
    provisioningStatus: effectiveProvisioningStatus(c), provisioningArmedUntil: c.provisioningArmedUntil ?? null,
    imei: d.gsm?.imei ?? null, macAddress: c.macAddress ?? null, simIccid: c.simIccid ?? null,
    credentialsIssued: !!c.credentialsIssuedAt, recoveryRequestedAt: c.recoveryRequestedAt ?? null,
  };
};

/** POST /api/controllers/:id/arm-provisioning { minutes? } — open the bootstrap window. */
export async function armProvisioning(req: Request, res: Response) {
  try {
    const parsed = armSchema.safeParse(req.body ?? {});
    if (!parsed.success) return refuse(res, 400, 'VALIDATION_ERROR', 'minutes must be 1–1440');
    const device = req.controllerDevice;
    const status = effectiveProvisioningStatus(device.controller);
    if (status === 'PROVISIONED') {
      return refuse(res, 409, 'USE_RESET_PROVISIONING', 'This controller is provisioned. Use Reset Provisioning (with a reason) to issue new credentials.');
    }
    const minutes = parsed.data.minutes ?? ARM_DEFAULT_MIN;
    const until = new Date(Date.now() + minutes * 60_000);
    const next = status === 'REPROVISION_ARMED' ? 'REPROVISION_ARMED' : 'ARMED';
    const before = snapshot(device);
    await NetworkDevice.updateOne({ _id: device._id }, { $set: { 'controller.provisioningStatus': next, 'controller.provisioningArmedUntil': until } });
    const updated: any = await NetworkDevice.findById(device._id);
    void logActivity(req.user, 'CONTROLLER_PROVISIONING_ARMED', 'controllers', device.name, String(device._id), { minutes, until: until.toISOString() },
      { before, after: snapshot(updated) });
    res.json({ provisioningStatus: next, provisioningArmedUntil: until.toISOString() });
  } catch (error) {
    console.error('armProvisioning error:', error);
    res.status(500).json({ error: 'Failed to arm provisioning' });
  }
}

/**
 * POST /api/controllers/:id/reset-provisioning { reason, macAddress?, imei?, simIccid?, armMinutes? }
 * Revokes the MQTT credential (hash removed → logins refused), closes the live session, optionally
 * records swapped hardware identifiers, and arms re-provisioning (REPROVISION_ARMED).
 */
export async function resetProvisioning(req: Request, res: Response) {
  try {
    const parsed = resetSchema.safeParse(req.body ?? {});
    if (!parsed.success) return refuse(res, 400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid request');
    const b = parsed.data;
    const device = req.controllerDevice;
    const $set: Record<string, unknown> = {};
    if (b.imei !== undefined) {
      const imei = b.imei.replace(/\s/g, '');
      if (!isValidImei(imei)) return refuse(res, 400, 'VALIDATION_ERROR', 'imei must be 15 digits with a valid check digit');
      const other = await NetworkDevice.findOne({ 'gsm.imei': imei, 'controller.controllerId': { $exists: true }, _id: { $ne: device._id } });
      if (other) return refuse(res, 409, 'DUPLICATE_IMEI', 'Another controller is registered with this IMEI.');
      $set['gsm.imei'] = imei;
    }
    if (b.macAddress !== undefined) {
      const mac = normalizeMac(b.macAddress);
      if (!mac) return refuse(res, 400, 'VALIDATION_ERROR', 'macAddress must be a MAC address');
      const other = await NetworkDevice.findOne({ 'controller.macAddress': mac, _id: { $ne: device._id } });
      if (other) return refuse(res, 409, 'DUPLICATE_MAC', 'Another controller is registered with this MAC address.');
      $set['controller.macAddress'] = mac;
    }
    if (b.simIccid !== undefined) {
      const iccid = normalizeIccid(b.simIccid);
      if (!iccid) return refuse(res, 400, 'VALIDATION_ERROR', 'simIccid must be 18–22 digits');
      $set['controller.simIccid'] = iccid;
    }
    const minutes = b.armMinutes ?? ARM_DEFAULT_MIN;
    const until = new Date(Date.now() + minutes * 60_000);
    const before = snapshot(device);
    await NetworkDevice.updateOne({ _id: device._id }, {
      $set: { ...$set, 'controller.provisioningStatus': 'REPROVISION_ARMED', 'controller.provisioningArmedUntil': until, 'controller.recoveryRequestedAt': null, 'controller.credentialsRotatedAt': new Date() },
      $unset: { 'controller.mqttPasswordHash': '' },
    });
    const sessionClosed = controllerService.disconnectSession(device.controller.controllerId);
    const updated: any = await NetworkDevice.findById(device._id);
    void logActivity(req.user, 'CONTROLLER_PROVISIONING_RESET', 'controllers', device.name, String(device._id), {
      reason: b.reason, sessionClosed, armMinutes: minutes, hardwareSwap: Object.keys($set).map((k) => k.split('.').pop()),
    }, { before, after: snapshot(updated) });
    res.json({ provisioningStatus: 'REPROVISION_ARMED', provisioningArmedUntil: until.toISOString(), sessionClosed, credentialsRevoked: true });
  } catch (error) {
    console.error('resetProvisioning error:', error);
    res.status(500).json({ error: 'Failed to reset provisioning' });
  }
}

/** POST /api/controllers/:id/revoke-provisioning { reason } — revoke credentials and disarm (REVOKED). */
export async function revokeProvisioning(req: Request, res: Response) {
  try {
    const parsed = revokeSchema.safeParse(req.body ?? {});
    if (!parsed.success) return refuse(res, 400, 'VALIDATION_ERROR', 'Give a reason (3–300 characters)');
    const device = req.controllerDevice;
    const before = snapshot(device);
    await NetworkDevice.updateOne({ _id: device._id }, {
      $set: { 'controller.provisioningStatus': 'REVOKED', 'controller.provisioningArmedUntil': null },
      $unset: { 'controller.mqttPasswordHash': '' },
    });
    const sessionClosed = controllerService.disconnectSession(device.controller.controllerId);
    const updated: any = await NetworkDevice.findById(device._id);
    void logActivity(req.user, 'CONTROLLER_PROVISIONING_REVOKED', 'controllers', device.name, String(device._id), { reason: parsed.data.reason, sessionClosed },
      { before, after: snapshot(updated) });
    res.json({ provisioningStatus: 'REVOKED', sessionClosed });
  } catch (error) {
    console.error('revokeProvisioning error:', error);
    res.status(500).json({ error: 'Failed to revoke provisioning' });
  }
}

// ─── Bulk import ──────────────────────────────────────────────────────────────

export const BULK_MAX_ROWS = 1000;
export const BULK_COLUMNS = ['controllerId', 'name', 'imei', 'macAddress', 'simIccid', 'projectCode', 'plantCode', 'siteCode', 'boardProfileCode', 'hardwareRevision', 'apn', 'armMinutes'] as const;
type BulkRow = Partial<Record<(typeof BULK_COLUMNS)[number], string | number | null>>;
const bulkSchema = z.object({
  dryRun: z.boolean().optional(),
  rows: z.array(z.record(z.string(), z.union([z.string().max(200), z.number(), z.null()]))).min(1).max(BULK_MAX_ROWS),
}).strict();

interface RowResult { row: number; controllerId: string; status: 'valid' | 'error' | 'created'; errors: string[]; deviceId?: string }

/**
 * POST /api/controllers/bulk-import { rows, dryRun? } — engineering roles. Each row is validated
 * independently (identity format, duplicates in the batch and in the database, hierarchy codes in
 * the caller's scope, board profile revision). dryRun → report only. Otherwise every VALID row is
 * created (owned by the caller) and invalid rows are skipped. armMinutes: blank / missing → ARMED
 * for 24 h (AUTO_ARM_DEFAULT_MIN), 1–1440 → ARMED for that long, 0 → not armed. MAC / ICCID are
 * optional: when blank they are captured and locked by the first successful bootstrap.
 */
export async function bulkImportControllers(req: Request, res: Response) {
  try {
    const parsed = bulkSchema.safeParse(req.body ?? {});
    if (!parsed.success) return refuse(res, 400, 'VALIDATION_ERROR', parsed.error.issues[0] ? `${parsed.error.issues[0].path.join('.')}: ${parsed.error.issues[0].message}` : 'Invalid request');
    const dryRun = parsed.data.dryRun === true;
    const rows = parsed.data.rows as BulkRow[];
    const str = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());

    const unknownCols = new Set<string>();
    rows.forEach((r) => Object.keys(r).forEach((k) => { if (!(BULK_COLUMNS as readonly string[]).includes(k)) unknownCols.add(k); }));
    if (unknownCols.size) return refuse(res, 400, 'VALIDATION_ERROR', `Unknown column(s): ${[...unknownCols].join(', ')}`);

    // Caches (codes repeat across thousands of rows).
    const projectByCode = new Map<string, any>(); const plantByKey = new Map<string, any>(); const siteByKey = new Map<string, any>(); const profileByKey = new Map<string, any>();
    const visible = new Map<string, boolean>();
    const project = async (code: string) => {
      if (!projectByCode.has(code)) projectByCode.set(code, await Project.findOne({ code }));
      const p = projectByCode.get(code);
      if (p && !visible.has(String(p._id))) visible.set(String(p._id), await canSeeProject(req.user, p._id));
      return p && visible.get(String(p._id)) ? p : null;
    };
    const plant = async (pid: string, code: string) => { const k = `${pid}|${code}`; if (!plantByKey.has(k)) plantByKey.set(k, await Plant.findOne({ projectId: pid, code })); return plantByKey.get(k); };
    const site = async (pid: string, code: string) => { const k = `${pid}|${code}`; if (!siteByKey.has(k)) siteByKey.set(k, await Site.findOne({ projectId: pid, code })); return siteByKey.get(k); };
    const profile = async (code: string, rev: string) => {
      const k = `${code}|${rev}`;
      if (!profileByKey.has(k)) profileByKey.set(k, code ? await BoardProfile.findOne({ code, hardwareRevision: rev }) : await BoardProfile.findOne({ isDefault: true, status: 'active' }));
      return profileByKey.get(k);
    };

    const seen = { asset: new Set<string>(), imei: new Set<string>(), mac: new Set<string>(), iccid: new Set<string>() };
    const prepared: Array<{ result: RowResult; doc?: Record<string, unknown> }> = [];
    for (const [i, r] of rows.entries()) {
      const errors: string[] = [];
      const assetId = normalizeAssetId(str(r.controllerId));
      const name = str(r.name);
      const imei = str(r.imei).replace(/\s/g, '');
      const macRaw = str(r.macAddress); const mac = macRaw ? normalizeMac(macRaw) : null;
      const iccidRaw = str(r.simIccid); const iccid = iccidRaw ? normalizeIccid(iccidRaw) : null;
      const apn = str(r.apn);
      const armRaw = str(r.armMinutes);
      if (!ASSET_ID_REGEX.test(assetId)) errors.push('controllerId: 2–40 letters, digits, - or _');
      if (!name || name.length > 80) errors.push('name: required, at most 80 characters');
      if (!isValidImei(imei)) errors.push('imei: 15 digits with a valid check digit');
      if (macRaw && !mac) errors.push('macAddress: not a MAC address');
      if (iccidRaw && !iccid) errors.push('simIccid: 18–22 digits');
      if (apn && !APN_REGEX.test(apn)) errors.push('apn: letters, digits, . - _ (max 63)');
      // Blank / missing armMinutes → auto-armed for 24 h (zero-touch ready); 0 → registered, not armed.
      const minutes = armRaw === '' ? AUTO_ARM_DEFAULT_MIN : armRaw === '0' ? 0 : armMinutes(armRaw, 0);
      if (minutes === null) errors.push('armMinutes: 0–1440');
      for (const [set, v, label] of [[seen.asset, assetId, 'controllerId'], [seen.imei, imei, 'imei'], [seen.mac, mac, 'macAddress'], [seen.iccid, iccid, 'simIccid']] as const) {
        if (!v) continue;
        if ((set as Set<string>).has(v as string)) errors.push(`${label}: duplicated in this file`); else (set as Set<string>).add(v as string);
      }

      // Hierarchy (codes, in scope).
      let proj: any = null; let pl: any = null; let st: any = null;
      const projectCode = str(r.projectCode).toUpperCase(); const plantCode = str(r.plantCode).toUpperCase(); const siteCode = str(r.siteCode).toUpperCase();
      if ((plantCode || siteCode) && !projectCode) errors.push('projectCode: required with plantCode / siteCode');
      if (projectCode) {
        proj = await project(projectCode);
        if (!proj) errors.push(`projectCode: unknown project ${projectCode}`);
        else if (proj.status === 'inactive') errors.push(`projectCode: project ${projectCode} is inactive`);
        if (proj && plantCode) { pl = await plant(String(proj._id), plantCode); if (!pl) errors.push(`plantCode: unknown plant ${plantCode} in ${projectCode}`); }
        if (proj && siteCode) {
          st = await site(String(proj._id), siteCode);
          if (!st) errors.push(`siteCode: unknown site ${siteCode} in ${projectCode}`);
          else if (pl && String(st.plantId) !== String(pl._id)) errors.push(`siteCode: ${siteCode} is not in plant ${plantCode}`);
          else if (!pl) pl = await Plant.findById(st.plantId);
        }
        if ([proj, pl, st].some((n) => n && n.status === 'inactive') && !errors.some((e) => e.includes('inactive'))) errors.push('hierarchy: an inactive project / plant / site cannot receive controllers');
      }

      // Board profile revision.
      const profileCode = str(r.boardProfileCode).toUpperCase(); const rev = str(r.hardwareRevision);
      if (!!profileCode !== !!rev) errors.push('boardProfileCode and hardwareRevision go together');
      const bp = errors.some((e) => e.startsWith('boardProfileCode')) ? null : await profile(profileCode, rev);
      if (!bp && !errors.some((e) => e.startsWith('boardProfileCode'))) errors.push(profileCode ? `board profile ${profileCode} ${rev} not found` : 'no default board profile; give boardProfileCode + hardwareRevision');
      else if (bp && bp.status !== 'active') errors.push(`board profile ${bp.code} ${bp.hardwareRevision} is archived`);

      prepared.push({
        result: { row: i + 1, controllerId: assetId, status: errors.length ? 'error' : 'valid', errors },
        doc: errors.length ? undefined : {
          name, assetId, imei, mac, iccid, apn, minutes, proj, pl, st, bp,
        },
      });
    }

    // Duplicates against existing controllers (one query per identifier kind).
    const valid = prepared.filter((p) => p.doc);
    const existing = async (path: string, values: string[]) => values.length
      ? new Set(((await NetworkDevice.find({ [path]: { $in: values }, 'controller.controllerId': { $exists: true } }).select(path)) as any[])
        .map((d) => String(path.split('.').reduce((o: any, k) => o?.[k], d))))
      : new Set<string>();
    const [assets, imeis, macs] = await Promise.all([
      existing('controller.assetId', valid.map((p) => p.doc!.assetId as string)),
      existing('gsm.imei', valid.map((p) => p.doc!.imei as string)),
      existing('controller.macAddress', valid.map((p) => p.doc!.mac as string).filter(Boolean)),
    ]);
    for (const p of valid) {
      const d = p.doc!;
      if (assets.has(d.assetId as string)) p.result.errors.push('controllerId: already registered');
      if (imeis.has(d.imei as string)) p.result.errors.push('imei: already registered');
      if (d.mac && macs.has(d.mac as string)) p.result.errors.push('macAddress: already registered');
      if (p.result.errors.length) { p.result.status = 'error'; p.doc = undefined; }
    }

    let created = 0;
    if (!dryRun) {
      const model = CONTROLLER_MODELS[0];
      for (const p of prepared) {
        if (!p.doc) continue;
        const d = p.doc as any;
        try {
          const now = new Date();
          const dev: any = await NetworkDevice.create({
            name: d.name, protocol: 'gsm', status: 'provisioning', owner: req.user._id, tags: [],
            gsm: { imei: d.imei },
            controller: {
              controllerId: generateControllerId(), model, assetId: d.assetId, io: ioConfigForModel(model), rejectedTelemetryCount: 0,
              registration: {
                communicationType: '4G', siteName: d.st?.name ?? 'Unassigned', registeredBy: req.user._id, registeredAt: now,
                ...(d.proj ? { projectId: d.proj._id, project: d.proj.name } : {}),
                ...(d.pl ? { plantId: d.pl._id, plantName: d.pl.name } : {}),
                ...(d.st ? { siteId: d.st._id } : {}),
              },
              boardProfileId: d.bp._id, hardwareRevision: d.bp.hardwareRevision, expectedPinoutHash: d.bp.pinoutHash,
              ...(d.mac ? { macAddress: d.mac } : {}), ...(d.iccid ? { simIccid: d.iccid } : {}), ...(d.apn ? { apn: d.apn } : {}),
              provisioningStatus: d.minutes > 0 ? 'ARMED' : 'UNPROVISIONED',
              ...(d.minutes > 0 ? { provisioningArmedUntil: new Date(now.getTime() + d.minutes * 60_000) } : {}),
              bootstrapCount: 0,
            },
          });
          p.result.status = 'created';
          p.result.deviceId = String(dev._id);
          created += 1;
        } catch (err: any) {
          p.result.status = 'error';
          p.result.errors.push(err?.code === 11000 ? 'duplicate (registered concurrently)' : 'could not be created');
        }
      }
    }
    const results = prepared.map((p) => p.result);
    const summary = {
      dryRun, total: rows.length,
      valid: results.filter((r) => r.status !== 'error').length,
      invalid: results.filter((r) => r.status === 'error').length,
      created,
    };
    void logActivity(req.user, dryRun ? 'CONTROLLER_BULK_IMPORT_VALIDATED' : 'CONTROLLER_BULK_IMPORT', 'controllers', `${rows.length} rows`, undefined, {
      ...summary, firstErrors: results.filter((r) => r.status === 'error').slice(0, 5).map((r) => ({ row: r.row, errors: r.errors.slice(0, 2) })),
    });
    res.status(dryRun ? 200 : created ? 201 : 200).json({ ...summary, rows: results });
  } catch (error) {
    console.error('bulkImportControllers error:', error);
    res.status(500).json({ error: 'Bulk import failed' });
  }
}


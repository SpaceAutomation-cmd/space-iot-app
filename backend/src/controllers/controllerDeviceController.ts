/**
 * REST handlers for 4G I/O controllers (/api/controllers).
 *
 * Every handler runs after `auth`; per-controller handlers also run after
 * `loadOwnedController` (owner-only, 404 otherwise). Physical commands, provisioning and
 * credential rotation additionally require a CONTROL_ROLE (see controllerRoutes.ts).
 *
 * Credentials: per-controller MQTT passwords are returned ONCE (provision / rotate) with
 * Cache-Control: no-store, are never logged, and only their scrypt hash is stored.
 * The platform's shared broker credentials are never returned by any endpoint.
 */
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand, OPEN_COMMAND_STATUSES } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import {
  CONTROLLER_MODELS, CONTROLLER_MODEL_CATALOG, AO_MAX_V, AO_MIN_V, AO_CONFIRM_TOLERANCE_V, COMMAND_TIMEOUT_MS,
  LIVE_MAX_AGE_MS, OFFLINE_AFTER_MS, HISTORY_INTERVAL_MS, HISTORY_RETENTION_DAYS,
  ASSET_ID_REGEX, commandTopic, stateTopic, ioConfigForModel, isValidImei, normalizeAssetId,
  ControllerIoConfig, ControllerModel, IO_LIMITS, effectiveIo, ioForProfile, ioSummary, sameIo,
  CHANNEL_TAG_MAX, CHANNEL_STATE_TEXT_MAX, CHANNEL_UNIT_MAX, CHANNEL_ALARM_MESSAGE_MAX, DI_ALARM_STATES, DI_ALARM_SEVERITIES,
  controllerRoom,
} from '../services/controllerProtocol';
import { controllerAlarmEngine } from '../services/controllerAlarmEngine';
import crypto from 'crypto';
import { BoardProfile } from '../models/BoardProfile';
import { APN_REGEX, normalizeIccid, normalizeMac } from '../services/boardProfiles';
import { ARM_MAX_MIN, publicMqttEndpoint } from '../services/provisioning';
import { ENGINEERING_ROLES } from '../middleware/authorize';
import {
  AI_OPERATORS, INTERLOCK_ACTIONS, INTERLOCK_ID_REGEX, INTERLOCK_REASON_MAX, INTERLOCK_TARGETS, INTERLOCK_TYPES, MAX_INTERLOCKS,
  describeCondition, normalizeRules,
} from '../services/controllerInterlocks';
import {
  AssignmentRejection, AssignmentRequest, ResolvedAssignment, controllerHierarchyFilter, resolveAssignment,
} from '../services/hierarchyScope';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';
import { User } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { generateControllerId, generateMqttPassword, hashSecret } from '../services/controllerCredentials';
import { controllerService, ControllerServiceError, controllerFeatureFlags, publicCommand } from '../services/controllerService';
import { logActivity } from '../utils/logActivity';

type MqttMode = 'local' | 'aws' | 'cloud';
const mqttMode = (): MqttMode => {
  const m = process.env.MQTT_MODE;
  return m === 'aws' || m === 'cloud' ? m : 'local';
};

const THRESHOLDS = {
  liveMaxAgeMs: LIVE_MAX_AGE_MS,
  offlineAfterMs: OFFLINE_AFTER_MS,
  commandTimeoutMs: COMMAND_TIMEOUT_MS,
  historyIntervalMs: HISTORY_INTERVAL_MS,
  historyRetentionDays: HISTORY_RETENTION_DAYS,
  aoMinV: AO_MIN_V,
  aoMaxV: AO_MAX_V,
  aoConfirmToleranceV: AO_CONFIRM_TOLERANCE_V,
};

// ─── Validation schemas ───────────────────────────────────────────────────────

// Registration (D3.1). Strict: unknown keys (e.g. `io`, `controller`, `mqttPassword`) are
// rejected, so IO counts and the MQTT identity can never be supplied by the client.
const isBlank = (v: unknown) => typeof v === 'string' && v.trim() === '';
const blankToUndefined = (v: unknown) => (isBlank(v) ? undefined : v);
const blankToNull = (v: unknown) => (isBlank(v) ? null : v);

const fieldSchemas = {
  name: z.string().trim().min(1, 'Controller name is required').max(80),
  assetId: z.string().trim().transform(normalizeAssetId).pipe(z.string().regex(
    ASSET_ID_REGEX, 'Controller ID must be 2-40 characters: letters, digits, hyphens or underscores, starting with a letter or digit',
  )),
  model: z.enum(CONTROLLER_MODELS, { error: 'Unsupported controller model' }),
  communicationType: z.enum(['4G', 'GSM'], { error: 'Communication type must be 4G or GSM' }),
  imei: z.string().trim().refine(isValidImei, 'IMEI must be 15 digits with a valid check digit'),
  project: z.string().trim().min(1, 'Project is required').max(80),
  siteName: z.string().trim().min(1, 'Site / location name is required').max(120),
  simNumber: z.string().trim().regex(/^\+?[0-9][0-9 -]{5,18}$/, 'SIM number must be 6-19 digits (optional leading +)'),
  simProvider: z.string().trim().max(60),
  description: z.string().trim().max(300),
  installationNotes: z.string().trim().max(1000),
  hardwareVersion: z.string().trim().max(32),
  firmwareVersion: z.string().trim().max(32),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
};

const OPTIONAL_FIELDS = ['simNumber', 'simProvider', 'description', 'installationNotes', 'hardwareVersion', 'firmwareVersion'] as const;
/** Fleet commissioning hardware identity (MAC / ICCID normalized in the handler). */
const hwFields = {
  macAddress: z.string().trim().max(24),
  simIccid: z.string().trim().max(24),
  apn: z.string().trim().regex(APN_REGEX, 'APN: letters, digits, . - _ (max 63)'),
};
/** Phase 2B hierarchy links (ids of Project / Plant / Site). */
const hierarchyId = (label: string) => z.string().trim().refine((v) => mongoose.isValidObjectId(v), `${label} must be an id from the project list`);
const optionalOnCreate = <T extends z.ZodType>(s: T) => z.preprocess(blankToUndefined, s.optional());
/** Update: omitted = unchanged; null or blank = cleared. */
const clearable = <T extends z.ZodType>(s: T) => z.preprocess(blankToNull, z.union([z.null(), s]).optional());

const ioCount = (kind: keyof ControllerIoConfig) =>
  z.number().int(`ioCounts.${kind}: whole number`).min(0, `ioCounts.${kind}: 0 or more`).max(IO_LIMITS[kind], `ioCounts.${kind}: at most ${IO_LIMITS[kind]}`);
const ioCountsSchema = z.object({ di: ioCount('di'), do: ioCount('do'), ai: ioCount('ai'), ao: ioCount('ao') }).strict()
  .refine((io) => io.di + io.do + io.ai + io.ao >= 1, { message: 'ioCounts: configure at least one I/O channel' });

const registerSchema = z.object({
  name: fieldSchemas.name,
  assetId: fieldSchemas.assetId,
  model: fieldSchemas.model,
  communicationType: fieldSchemas.communicationType,
  imei: fieldSchemas.imei,
  // Optional: omitted, null or blank = no project. When given, the project rules below still apply.
  project: z.preprocess((v) => (v === null ? undefined : v), optionalOnCreate(fieldSchemas.project)),
  // Phase 2B: real hierarchy. A site implies its plant and project; siteName then comes from the site.
  projectId: z.preprocess((v) => (v === null ? undefined : v), optionalOnCreate(hierarchyId('projectId'))),
  plantId: z.preprocess((v) => (v === null ? undefined : v), optionalOnCreate(hierarchyId('plantId'))),
  siteId: z.preprocess((v) => (v === null ? undefined : v), optionalOnCreate(hierarchyId('siteId'))),
  // Fleet commissioning: board profile revision + hardware identity.
  boardProfileId: z.preprocess((v) => (v === null ? undefined : v), optionalOnCreate(hierarchyId('boardProfileId'))),
  // I/O counts (0 to N per type, at least one channel). With a board profile they must match its
  // pin lists (they are taken from it when omitted); without one they replace the model's 4/4/2/2.
  ioCounts: z.preprocess((v) => (v === null ? undefined : v), ioCountsSchema.optional()),
  macAddress: optionalOnCreate(hwFields.macAddress),
  simIccid: optionalOnCreate(hwFields.simIccid),
  apn: optionalOnCreate(hwFields.apn),
  // Zero-touch: arm for bootstrap at registration (minutes, 0 = not armed). Engineering roles only.
  armMinutes: z.preprocess((v) => (v === null ? undefined : v), z.number().int().min(0).max(ARM_MAX_MIN, `armMinutes: 0–${ARM_MAX_MIN}`).optional()),
  siteName: optionalOnCreate(fieldSchemas.siteName),
  simNumber: optionalOnCreate(fieldSchemas.simNumber),
  simProvider: optionalOnCreate(fieldSchemas.simProvider),
  description: optionalOnCreate(fieldSchemas.description),
  installationNotes: optionalOnCreate(fieldSchemas.installationNotes),
  hardwareVersion: optionalOnCreate(fieldSchemas.hardwareVersion),
  firmwareVersion: optionalOnCreate(fieldSchemas.firmwareVersion),
  latitude: optionalOnCreate(fieldSchemas.latitude),
  longitude: optionalOnCreate(fieldSchemas.longitude),
}).strict().refine((b) => (b.latitude === undefined) === (b.longitude === undefined), {
  message: 'Latitude and longitude must be provided together', path: ['latitude'],
}).refine((b) => b.siteId !== undefined || b.siteName !== undefined, {
  message: 'Site / location name is required (or choose a site)', path: ['siteName'],
}).refine((b) => !(b.project && (b.projectId || b.plantId || b.siteId)), {
  message: 'Choose a project from the list or give a project label, not both', path: ['project'],
});

// The model (and therefore IO configuration) is immutable after registration.
const updateSchema = z.object({
  name: fieldSchemas.name.optional(),
  assetId: fieldSchemas.assetId.optional(),
  communicationType: fieldSchemas.communicationType.optional(),
  imei: fieldSchemas.imei.optional(),
  project: clearable(fieldSchemas.project),   // omitted = unchanged; null or blank = removed (and unlinks)
  // Phase 2B links: omitted = unchanged; null or blank = removed (with the levels below it).
  projectId: clearable(hierarchyId('projectId')),
  plantId: clearable(hierarchyId('plantId')),
  siteId: clearable(hierarchyId('siteId')),
  boardProfileId: clearable(hierarchyId('boardProfileId')),
  macAddress: clearable(hwFields.macAddress),
  simIccid: clearable(hwFields.simIccid),
  apn: clearable(hwFields.apn),
  siteName: fieldSchemas.siteName.optional(),
  simNumber: clearable(fieldSchemas.simNumber),
  simProvider: clearable(fieldSchemas.simProvider),
  description: clearable(fieldSchemas.description),
  installationNotes: clearable(fieldSchemas.installationNotes),
  hardwareVersion: clearable(fieldSchemas.hardwareVersion),
  firmwareVersion: clearable(fieldSchemas.firmwareVersion),
  latitude: clearable(fieldSchemas.latitude),
  longitude: clearable(fieldSchemas.longitude),
}).strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'No changes supplied' })
  .refine((b) => (b.latitude === undefined) === (b.longitude === undefined) && (b.latitude === null) === (b.longitude === null), {
    message: 'Latitude and longitude must be changed together', path: ['latitude'],
  })
  .refine((b) => !(b.project && (b.projectId || b.plantId || b.siteId)), {
    message: 'Choose a project from the list or give a project label, not both', path: ['project'],
  });

// Channel configuration (display only). Blank text = not set. Array lengths are checked
// against the controller model's IO counts in the handler.
const optText = (max: number) => z.preprocess(blankToUndefined, z.string().trim().max(max).optional());
const optNumber = (s: z.ZodNumber) => z.preprocess((v) => (v === null || isBlank(v) ? undefined : v), s.optional());
const SCALE_LIMIT = 1e9;
const scaleNumber = z.number().min(-SCALE_LIMIT).max(SCALE_LIMIT);

const optEnum = <T extends readonly [string, ...string[]]>(values: T) =>
  z.preprocess((v) => (v === null || isBlank(v) ? undefined : v), z.enum(values).optional());
const LIMIT_FIELDS = ['lowLow', 'low', 'high', 'highHigh'] as const;

const channelsSchema = z.object({
  di: z.array(z.object({
    tag: optText(CHANNEL_TAG_MAX),
    onText: optText(CHANNEL_STATE_TEXT_MAX),
    offText: optText(CHANNEL_STATE_TEXT_MAX),
    // Phase 2A alarm rule (engineer / admin only — see updateControllerChannels).
    alarmOnState: optEnum(DI_ALARM_STATES),
    alarmSeverity: optEnum(DI_ALARM_SEVERITIES),
    alarmMessage: optText(CHANNEL_ALARM_MESSAGE_MAX),
  }).strict()).max(64),
  do: z.array(z.object({
    tag: optText(CHANNEL_TAG_MAX),
    feedbackDi: optNumber(z.number().int().min(1).max(64)),
  }).strict()).max(64),
  ai: z.array(z.object({
    tag: optText(CHANNEL_TAG_MAX),
    unit: optText(CHANNEL_UNIT_MAX),
    inMin: optNumber(scaleNumber),
    inMax: optNumber(scaleNumber),
    outMin: optNumber(scaleNumber),
    outMax: optNumber(scaleNumber),
    decimals: optNumber(z.number().int().min(0).max(4)),
    // Phase 2A alarm limits in engineering units (engineer / admin only).
    alarmsEnabled: z.preprocess((v) => (v === null ? undefined : v), z.boolean().optional()),
    lowLow: optNumber(scaleNumber),
    low: optNumber(scaleNumber),
    high: optNumber(scaleNumber),
    highHigh: optNumber(scaleNumber),
    deadband: optNumber(z.number().min(0).max(SCALE_LIMIT)),
  }).strict()
    .refine((c) => [c.inMin, c.inMax, c.outMin, c.outMax].every((v) => v === undefined) || [c.inMin, c.inMax, c.outMin, c.outMax].every((v) => v !== undefined), {
      message: 'Scaling needs all four values (input min/max and output min/max) or none',
    })
    .refine((c) => c.inMin === undefined || (c.inMax as number) > c.inMin, { message: 'Input max must be greater than input min' })
    .refine((c) => c.outMin === undefined || c.outMax !== c.outMin, { message: 'Output min and max must differ' })
    .refine((c) => {
      const set = LIMIT_FIELDS.map((k) => c[k]).filter((v): v is number => v !== undefined);
      return set.every((v, i) => i === 0 || v > set[i - 1]);
    }, { message: 'Alarm limits must be ordered Low-Low < Low < High < High-High' })
    .refine((c) => c.alarmsEnabled !== true || LIMIT_FIELDS.some((k) => c[k] !== undefined), {
      message: 'Enable alarms only with at least one limit (LL, L, H or HH)',
    })
  ).max(64),
}).strict();

// Interlocks & permissives (Phase 2C). Replace-all; ids are kept when valid, otherwise generated.
const interlockConditionBody = z.discriminatedUnion('source', [
  z.object({ source: z.literal('DI'), channel: z.string().regex(/^DI[1-9][0-9]?$/, 'DI channel like DI1'), state: z.enum(['HIGH', 'LOW']) }).strict(),
  z.object({
    source: z.literal('AI'), channel: z.string().regex(/^AI[1-9][0-9]?$/, 'AI channel like AI1'),
    operator: z.enum(AI_OPERATORS), value: z.number().min(-SCALE_LIMIT).max(SCALE_LIMIT),
  }).strict(),
  z.object({ source: z.literal('CRITICAL_ALARM') }).strict(),
]);
const interlocksSchema = z.object({
  interlocks: z.array(z.object({
    id: z.string().optional(),
    target: z.enum(INTERLOCK_TARGETS),
    action: z.enum(INTERLOCK_ACTIONS),
    type: z.enum(INTERLOCK_TYPES).optional(),
    condition: interlockConditionBody,
    reason: z.string().trim().min(1, 'A reason is required (shown to operators when the rule blocks)').max(INTERLOCK_REASON_MAX),
    enabled: z.boolean().optional(),
  }).strict()).max(MAX_INTERLOCKS),
}).strict();

const commandSchema = z.object({
  channel: z.string().max(8),
  value: z.union([z.number(), z.boolean()]),
  clientRequestId: z.string().max(64),
}).strict();

function zodMessage(err: z.ZodError): string {
  const first = err.issues[0];
  return first ? `${first.path.join('.') || 'body'}: ${first.message}` : 'Invalid request';
}

// ─── Provisioning helpers ─────────────────────────────────────────────────────

function brokerProvisioning(mode: MqttMode, controllerId: string) {
  const permissions = [
    { topic: stateTopic(controllerId), allow: 'publish' },
    { topic: commandTopic(controllerId), allow: 'subscribe' },
  ];
  if (mode === 'local') {
    return {
      mode,
      enforcement: 'automatic',
      note: 'The local Aedes broker enforces these credentials and topic permissions automatically.',
      permissions,
    };
  }
  if (mode === 'cloud') {
    return {
      mode,
      enforcement: 'manual',
      note: 'Create this credential on the external broker (e.g. HiveMQ Cloud Access Management) with ONLY the permissions below and no others. Do not reuse the platform broker credentials. See docs/controllers-4g.md.',
      clientId: controllerId,
      permissions,
      denyAllOtherTopics: true,
    };
  }
  const region = process.env.AWS_REGION || 'REGION';
  const arn = (kind: string, name: string) => `arn:aws:iot:${region}:ACCOUNT_ID:${kind}/${name}`;
  return {
    mode,
    enforcement: 'manual',
    authentication: 'x509-certificate',
    note: 'AWS IoT uses a per-Thing X.509 certificate and policy — no password is issued. Create the Thing, attach a certificate and this policy. See docs/controllers-4g.md.',
    thingName: controllerId,
    clientId: controllerId,
    policy: {
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: 'iot:Connect', Resource: arn('client', controllerId) },
        { Effect: 'Allow', Action: 'iot:Publish', Resource: arn('topic', stateTopic(controllerId)) },
        { Effect: 'Allow', Action: 'iot:Subscribe', Resource: arn('topicfilter', commandTopic(controllerId)) },
        { Effect: 'Allow', Action: 'iot:Receive', Resource: arn('topic', commandTopic(controllerId)) },
      ],
    },
  };
}

function publicDevice(device: any) {
  const json = typeof device.toJSON === 'function' ? device.toJSON() : { ...device };
  if (json.controller) delete json.controller.mqttPasswordHash;
  return json;
}

function noStore(res: Response) {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

/** GET /api/controllers — the authenticated user's controllers only (optionally within a project / plant / site). */
export const listControllers = async (req: Request, res: Response) => {
  try {
    // Phase 2B: optional ?projectId (or "none") &plantId &siteId filters.
    const hierarchy = controllerHierarchyFilter(req.query as Record<string, unknown>);
    if (!hierarchy.ok) return res.status(400).json({ error: 'Invalid request', message: hierarchy.error, code: 'VALIDATION_ERROR' });
    const devices = await NetworkDevice.find({ owner: req.user._id, 'controller.controllerId': { $exists: true }, ...hierarchy.filter })
      .sort({ createdAt: -1 });
    res.json({
      controllers: devices.map((d: any) => ({ device: publicDevice(d), live: controllerService.snapshot(d) })),
      thresholds: THRESHOLDS,
      // Audit P1-7: read-only switches so the screens can explain "all offline" / "commands disabled".
      ...controllerFeatureFlags(),
    });
  } catch (error) {
    console.error('listControllers error:', error);
    res.status(500).json({ error: 'Failed to list controllers' });
  }
};

// ─── Activity feed (dashboard) ───────────────────────────────────────────────

const ACTIVITY_ACTION_REGEX = /^CONTROLLER_[A-Z_]{2,40}$/;
const SAFE_CODE_REGEX = /^[A-Za-z0-9_]{1,40}$/;
const ACTIVITY_MAX = 50;

/** Whitelist of activity details that may reach the browser (no IDs of users, no emails, no secrets). */
export function publicActivityDetails(details: unknown): Record<string, unknown> {
  if (!details || typeof details !== 'object') return {};
  const d = details as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof d.channel === 'string' && /^(DI|DO|AI|AO)([1-9]|[1-5][0-9]|6[0-4])$/.test(d.channel)) out.channel = d.channel;
  if (typeof d.requestedValue === 'number' && Number.isFinite(d.requestedValue)) out.requestedValue = d.requestedValue;
  for (const k of ['code', 'disconnectReason', 'authFailureReason', 'reason', 'severity'] as const) {
    if (typeof d[k] === 'string' && SAFE_CODE_REGEX.test(d[k] as string)) out[k] = d[k];
  }
  if (d.summary === true) out.summary = true;
  if (d.flapping === true) out.flapping = true;
  if (d.counts && typeof d.counts === 'object') {
    const counts: Record<string, number> = {};
    for (const [k, v] of Object.entries(d.counts as Record<string, unknown>)) {
      if (/^[a-z_]{1,32}$/.test(k) && typeof v === 'number' && Number.isInteger(v) && v >= 0) counts[k] = v;
    }
    if (Object.keys(counts).length) out.counts = counts;
  }
  return out;
}

/**
 * GET /api/controllers/activity?limit≤50 — latest controller events for the caller's OWN
 * controllers only (ownership via NetworkDevice.owner, never via the log's actor). Returns no
 * user names, e-mails or user IDs; the actor is reduced to 'system' | 'user'.
 */
export const listControllerActivity = async (req: Request, res: Response) => {
  try {
    const limit = Math.min(ACTIVITY_MAX, Math.max(1, Number(req.query.limit) || 30));
    const owned = await NetworkDevice.find(
      { owner: req.user._id, 'controller.controllerId': { $exists: true } }, { _id: 1, name: 1 },
    );
    const names = new Map(owned.map((d: any) => [String(d._id), String(d.name ?? '')]));
    if (names.size === 0) return res.json({ activity: [] });
    const logs = await ActivityLog.find({ module: 'controllers', targetId: { $in: [...names.keys()] } })
      .sort({ timestamp: -1 })
      .limit(limit);
    res.json({
      activity: (logs as any[])
        .filter((l) => typeof l.action === 'string' && ACTIVITY_ACTION_REGEX.test(l.action))
        .map((l) => ({
          id: String(l._id),
          action: l.action,
          deviceId: String(l.targetId),
          controllerName: names.get(String(l.targetId)) ?? '',
          timestamp: l.timestamp,
          actor: l.userRole === 'system' ? 'system' : 'user',
          details: publicActivityDetails(l.details),
        })),
    });
  } catch (error) {
    console.error('listControllerActivity error:', error);
    res.status(500).json({ error: 'Failed to load controller activity' });
  }
};

// ─── Registration helpers ─────────────────────────────────────────────────────

const PROJECT_ADMIN_ROLES = ['super_admin', 'admin'];
const canAssignAnyProject = (user: any) => PROJECT_ADMIN_ROLES.includes(user?.role);

/** Project names already assigned to users (there is no Project entity). Case-insensitive de-dup. */
async function knownProjects(): Promise<string[]> {
  const rows: any[] = await User.find({ project: { $exists: true } }).select('project').lean();
  const byKey = new Map<string, string>();
  for (const r of rows) {
    const name = typeof r?.project === 'string' ? r.project.trim() : '';
    if (name && !byKey.has(name.toLowerCase())) byKey.set(name.toLowerCase(), name);
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}

async function assignableProjects(user: any): Promise<string[]> {
  if (canAssignAnyProject(user)) return knownProjects();
  const own = typeof user?.project === 'string' ? user.project.trim() : '';
  return own ? [own] : [];
}

type Rejection = { status: number; code: string; message: string };

/** Resolves the requested project to its canonical name, or explains why it is not allowed. */
async function resolveProject(user: any, requested: string): Promise<{ project: string } | Rejection> {
  const wanted = requested.trim().toLowerCase();
  if (canAssignAnyProject(user)) {
    const match = (await knownProjects()).find((p) => p.toLowerCase() === wanted);
    return match
      ? { project: match }
      : { status: 400, code: 'UNKNOWN_PROJECT', message: 'Unknown project. Choose a project that is assigned to at least one user.' };
  }
  const own = typeof user?.project === 'string' ? user.project.trim() : '';
  if (!own) return { status: 403, code: 'NO_PROJECT_ASSIGNED', message: 'Your account has no project assigned. Ask an administrator to assign one.' };
  if (own.toLowerCase() !== wanted) return { status: 403, code: 'PROJECT_NOT_ALLOWED', message: 'You can only assign controllers to your own project.' };
  return { project: own };
}

/** Asset ID and IMEI are unique across ALL registered controllers (not only the caller's). */
async function findIdentityConflict(assetId: string | undefined, imei: string | undefined, excludeId?: string): Promise<Rejection | null> {
  const other = (d: any) => d && String(d._id) !== excludeId;
  if (assetId && other(await NetworkDevice.findOne({ 'controller.assetId': assetId }))) {
    return { status: 409, code: 'DUPLICATE_CONTROLLER_ID', message: `Controller ID ${assetId} is already registered.` };
  }
  if (imei && other(await NetworkDevice.findOne({ 'gsm.imei': imei, 'controller.controllerId': { $exists: true } }))) {
    return { status: 409, code: 'DUPLICATE_IMEI', message: 'A controller with this IMEI is already registered.' };
  }
  return null;
}

const isAssignmentRejection = (r: ResolvedAssignment | AssignmentRejection): r is AssignmentRejection => 'status' in r;

/** Registration fields for a resolved Project / Plant / Site (ids + synced display names). */
function assignmentFields(a: ResolvedAssignment): Record<string, unknown> {
  return {
    ...(a.project ? { projectId: a.project._id, project: a.project.name } : {}),
    ...(a.plant ? { plantId: a.plant._id, plantName: a.plant.name } : {}),
    ...(a.site ? { siteId: a.site._id, siteName: a.site.name } : {}),
  };
}

/**
 * Board profile + hardware identifiers for a create / update body. Returns the fields to set
 * (controller.*), the paths to unset, or a rejection. MAC addresses are unique among controllers.
 */
async function hardwareFields(body: { boardProfileId?: string | null; macAddress?: string | null; simIccid?: string | null; apn?: string | null }, excludeId?: string):
  Promise<{ set: Record<string, unknown>; unset: string[]; profileIo?: ControllerIoConfig; profileLabel?: string } | Rejection> {
  let profileIo: ControllerIoConfig | undefined;
  let profileLabel: string | undefined;
  const set: Record<string, unknown> = {};
  const unset: string[] = [];
  if (body.boardProfileId === null) unset.push('boardProfileId', 'hardwareRevision', 'expectedPinoutHash');
  else if (body.boardProfileId !== undefined) {
    const bp: any = await BoardProfile.findById(body.boardProfileId);
    if (!bp) return { status: 400, code: 'UNKNOWN_BOARD_PROFILE', message: 'Unknown board profile.' };
    if (bp.status !== 'active') return { status: 409, code: 'BOARD_PROFILE_ARCHIVED', message: `Board profile ${bp.code} ${bp.hardwareRevision} is archived.` };
    Object.assign(set, { boardProfileId: bp._id, hardwareRevision: bp.hardwareRevision, expectedPinoutHash: bp.pinoutHash });
    profileIo = ioForProfile(bp);
    profileLabel = `${bp.code} ${bp.hardwareRevision}`;
  }
  if (body.macAddress === null) unset.push('macAddress');
  else if (body.macAddress !== undefined) {
    const mac = normalizeMac(body.macAddress);
    if (!mac) return { status: 400, code: 'VALIDATION_ERROR', message: 'macAddress must be a MAC address (e.g. AA:BB:CC:DD:EE:FF).' };
    const other: any = await NetworkDevice.findOne({ 'controller.macAddress': mac });
    if (other && String(other._id) !== excludeId) return { status: 409, code: 'DUPLICATE_MAC', message: 'A controller with this MAC address is already registered.' };
    set.macAddress = mac;
  }
  if (body.simIccid === null) unset.push('simIccid');
  else if (body.simIccid !== undefined) {
    const iccid = normalizeIccid(body.simIccid);
    if (!iccid) return { status: 400, code: 'VALIDATION_ERROR', message: 'simIccid must be 18–22 digits.' };
    set.simIccid = iccid;
  }
  if (body.apn === null) unset.push('apn');
  else if (body.apn !== undefined) set.apn = body.apn;
  return { set, unset, ...(profileIo ? { profileIo, profileLabel } : {}) };
}

/**
 * I/O counts for a new controller: the board profile's pin lists when one is chosen (ioCounts, if
 * also sent, must agree), otherwise the requested ioCounts, otherwise the model's 4/4/2/2.
 */
function registrationIo(requested: ControllerIoConfig | undefined, hw: { profileIo?: ControllerIoConfig; profileLabel?: string }, model: ControllerModel): ControllerIoConfig | Rejection {
  if (hw.profileIo) {
    if (requested && !sameIo(requested, hw.profileIo)) {
      return {
        status: 400, code: 'IO_COUNTS_MISMATCH',
        message: `Board profile ${hw.profileLabel} has ${ioSummary(hw.profileIo)}; the requested I/O is ${ioSummary(requested)}. Choose a matching profile or leave the I/O profile on the board's.`,
      };
    }
    return hw.profileIo;
  }
  return requested ? { ...requested } : ioConfigForModel(model);
}

const DUPLICATE_KEY: Rejection = { status: 409, code: 'DUPLICATE', message: 'This Controller ID or IMEI is already registered.' };
const reject = (res: Response, r: Rejection) => res.status(r.status).json({ error: r.message, message: r.message, code: r.code });
const validationError = (res: Response, err: z.ZodError) =>
  res.status(400).json({ error: 'Invalid request', message: zodMessage(err), code: 'VALIDATION_ERROR' });

/** GET /api/controllers/catalog — supported models and their fixed IO capability. */
export const getControllerCatalog = (_req: Request, res: Response) => {
  res.json({
    models: CONTROLLER_MODELS.map((id) => ({ id, label: CONTROLLER_MODEL_CATALOG[id].label, io: ioConfigForModel(id) })),
    // Per-controller I/O counts: 0 to ioLimits per type, at least one channel (ioCounts at registration).
    ioLimits: IO_LIMITS,
    // Fleet commissioning hints for the generated config.h (no secrets).
    broker: { ...publicMqttEndpoint(), mode: mqttMode() },
    bootstrap: { path: '/api/controllers/bootstrap', available: mqttMode() === 'local' },
  });
};

/** GET /api/controllers/projects — projects the caller may assign controllers to. */
export const getAssignableProjects = async (req: Request, res: Response) => {
  try {
    res.json({ projects: await assignableProjects(req.user), scope: canAssignAnyProject(req.user) ? 'all' : 'own' });
  } catch (error) {
    console.error('getAssignableProjects error:', error);
    res.status(500).json({ error: 'Failed to load projects' });
  }
};

/**
 * POST /api/controllers — register a 4G controller (owner + control role).
 * Creates the record ONLY: no MQTT password is generated or returned. Until credentials are
 * issued (POST /:id/credentials/rotate or a zero-touch bootstrap), the broker refuses it.
 * armMinutes > 0 (engineer / admin / super_admin only, like POST /:id/arm-provisioning) registers
 * it ARMED for zero-touch bootstrap; without a board profile the default library profile is used,
 * so an armed controller always has an expected pinout hash. MAC / ICCID are optional: when blank
 * they are captured and locked by the first successful bootstrap.
 */
export const registerController = async (req: Request, res: Response) => {
  try {
    const parsed = registerSchema.safeParse(req.body ?? {});
    if (!parsed.success) return validationError(res, parsed.error);
    const body = parsed.data;
    const armFor = body.armMinutes ?? 0;
    if (armFor > 0 && !(req.user.isActive !== false && ENGINEERING_ROLES.includes(req.user.role))) {
      void logActivity(req.user, 'ACCESS_DENIED', 'controllers', undefined, undefined, { action: 'arm_provisioning_at_registration', reason: 'role_not_permitted' });
      return reject(res, { status: 403, code: 'ARMING_NOT_PERMITTED', message: 'Only engineers and administrators can arm controllers for zero-touch provisioning. Register without arming.' });
    }
    if (armFor > 0 && body.boardProfileId === undefined) {
      const fallback: any = await BoardProfile.findOne({ isDefault: true, status: 'active' });
      if (!fallback) return reject(res, { status: 409, code: 'BOARD_PROFILE_REQUIRED', message: 'Choose a board profile: an armed controller needs an expected pinout.' });
      body.boardProfileId = String(fallback._id);
    }

    // Project is optional. Phase 2B: a project / plant / site from the hierarchy (ids); legacy
    // clients may still send a free-text project label, which follows the original rules.
    let projectName: string | undefined;
    let linked: Record<string, unknown> = {};
    if (body.projectId || body.plantId || body.siteId) {
      const resolved = await resolveAssignment(req.user, { projectId: body.projectId, plantId: body.plantId, siteId: body.siteId });
      if (isAssignmentRejection(resolved)) return reject(res, resolved);
      linked = assignmentFields(resolved);
      projectName = resolved.project?.name;
    } else if (body.project !== undefined) {
      const project = await resolveProject(req.user, body.project);
      if ('status' in project) return reject(res, project);
      projectName = project.project;
    }
    const conflict = await findIdentityConflict(body.assetId, body.imei);
    const hw = await hardwareFields(body);
    if ('status' in hw) return reject(res, hw);
    const io = registrationIo(body.ioCounts, hw, body.model);
    if ('status' in io) return reject(res, io);
    if (conflict) return reject(res, conflict);

    const registration: Record<string, unknown> = {
      communicationType: body.communicationType,
      ...(projectName !== undefined ? { project: projectName } : {}),
      siteName: body.siteName,
      ...linked,   // a linked site's name replaces the typed site name
      registeredBy: req.user._id,
      registeredAt: new Date(),
    };
    for (const key of OPTIONAL_FIELDS) {
      if (key !== 'description' && body[key] !== undefined) registration[key] = body[key];
    }

    let device: any = null;
    for (let attempt = 0; attempt < 3 && !device; attempt++) {
      try {
        device = await NetworkDevice.create({
          name: body.name,
          description: body.description,
          protocol: 'gsm',
          status: 'provisioning',
          owner: req.user._id,
          tags: [],
          gsm: {
            imei: body.imei,
            ...(body.latitude !== undefined && body.longitude !== undefined ? { location: { lat: body.latitude, lng: body.longitude } } : {}),
          },
          controller: {
            controllerId: generateControllerId(),   // system MQTT identity; never user-supplied
            model: body.model,
            assetId: body.assetId,
            io,
            registration,
            rejectedTelemetryCount: 0,
            ...hw.set,
            provisioningStatus: armFor > 0 ? 'ARMED' : 'UNPROVISIONED',
            ...(armFor > 0 ? { provisioningArmedUntil: new Date(Date.now() + armFor * 60_000) } : {}),
            bootstrapCount: 0,
          },
        });
      } catch (err: any) {
        if (err?.code !== 11000) throw err;
        // Retry only on an (astronomically unlikely) generated-ID collision; anything else is a
        // concurrent duplicate Asset ID / IMEI that slipped past the pre-check.
        if (!err.keyPattern || !('controller.controllerId' in err.keyPattern)) return reject(res, DUPLICATE_KEY);
      }
    }
    if (!device) return res.status(500).json({ error: 'Could not allocate a unique controller ID' });

    void logActivity(req.user, 'CONTROLLER_REGISTERED', 'controllers', device.name, String(device._id), {
      assetId: body.assetId, model: body.model, io, ...(projectName !== undefined ? { project: projectName } : {}),
      ...(linked.projectId ? { projectId: String(linked.projectId) } : {}),
      ...(linked.siteId ? { siteId: String(linked.siteId) } : {}),
      ...(armFor > 0 ? { armMinutes: armFor } : {}),
    });
    if (armFor > 0) {
      const until = device.controller?.provisioningArmedUntil;
      void logActivity(req.user, 'CONTROLLER_PROVISIONING_ARMED', 'controllers', device.name, String(device._id),
        { minutes: armFor, until: until ? new Date(until).toISOString() : null, via: 'registration' },
        { before: { provisioningStatus: null }, after: { provisioningStatus: 'ARMED', provisioningArmedUntil: until ?? null } });
    }
    res.status(201).json({ controller: publicDevice(device) });
  } catch (error) {
    console.error('registerController error:', error);
    res.status(500).json({ error: 'Failed to register controller' });
  }
};

/**
 * PATCH /api/controllers/:id — update registration metadata (owner + control role).
 * Model/IO, the MQTT identity, credentials and telemetry state are not editable here.
 * A controller provisioned before D3.1 (no registration yet) must supply the required fields.
 */
export const updateControllerRegistration = async (req: Request, res: Response) => {
  try {
    const parsed = updateSchema.safeParse(req.body ?? {});
    if (!parsed.success) return validationError(res, parsed.error);
    const body = parsed.data;
    const device = req.controllerDevice;
    const hasRegistration = !!device.controller?.registration;

    if (!hasRegistration) {
      const missing = (['assetId', 'imei', 'communicationType', 'siteName'] as const)
        .filter((k) => body[k] === undefined && !(k === 'siteName' && body.siteId));
      if (missing.length) {
        return reject(res, { status: 400, code: 'REGISTRATION_INCOMPLETE', message: `This controller is not registered yet. Also provide: ${missing.join(', ')}.` });
      }
    }

    const $set: Record<string, unknown> = {};
    const $unset: Record<string, ''> = {};

    const HIER = ['projectId', 'plantId', 'siteId', 'plantName'] as const;
    const unlinkAll = () => { for (const k of HIER) $unset[`controller.registration.${k}`] = ''; };
    const hierarchyTouched = body.projectId !== undefined || body.plantId !== undefined || body.siteId !== undefined;
    let linkedSite = !!device.controller?.registration?.siteId;   // site link after this update
    if (hierarchyTouched) {
      // Phase 2B. The lowest level given (site < plant < project) defines the levels above it.
      // A cleared (null) level clears the levels below it. When only an upper level changes, the
      // current lower levels are kept only if they still belong to it.
      const reg = device.controller?.registration ?? {};
      const cur = { projectId: reg.projectId ? String(reg.projectId) : null, plantId: reg.plantId ? String(reg.plantId) : null, siteId: reg.siteId ? String(reg.siteId) : null };
      const siteBelongsTo = async (plantId: string) =>
        !!cur.siteId && String(((await Site.findById(cur.siteId)) as any)?.plantId ?? '') === plantId;
      let request: AssignmentRequest;
      let keepingOnly = false;
      if (body.siteId) {
        request = { siteId: body.siteId, plantId: body.plantId || undefined, projectId: body.projectId || undefined };
      } else if (body.plantId) {
        request = { plantId: body.plantId, projectId: body.projectId || undefined };
        if (body.siteId === undefined && (await siteBelongsTo(body.plantId))) request.siteId = cur.siteId;
      } else if (body.projectId) {
        request = { projectId: body.projectId };
        const plant: any = body.plantId === undefined && cur.plantId ? await Plant.findById(cur.plantId) : null;
        if (plant && String(plant.projectId) === body.projectId) {
          request.plantId = cur.plantId;
          if (body.siteId === undefined && (await siteBelongsTo(String(plant._id)))) request.siteId = cur.siteId;
        }
      } else {
        // Only clearing: drop the cleared level and everything below it, keep the rest as is.
        keepingOnly = true;
        request = body.projectId === null ? {}
          : body.plantId === null ? { projectId: cur.projectId }
          : { projectId: cur.projectId, plantId: cur.plantId };
      }
      const resolved = await resolveAssignment(req.user, request, { allowInactive: keepingOnly });
      if (isAssignmentRejection(resolved)) return reject(res, resolved);
      unlinkAll();
      if (!resolved.project) $unset['controller.registration.project'] = '';
      for (const [k, v] of Object.entries(assignmentFields(resolved))) {
        delete $unset[`controller.registration.${k}`];
        $set[`controller.registration.${k}`] = v;
      }
      linkedSite = !!resolved.site;
    } else if (body.project === null) {
      $unset['controller.registration.project'] = '';   // cleared: the controller has no project
      unlinkAll();
      linkedSite = false;
    } else if (body.project !== undefined) {
      const project = await resolveProject(req.user, body.project);
      if ('status' in project) return reject(res, project);
      $set['controller.registration.project'] = project.project;
      unlinkAll();   // a free-text label replaces any linked project
      linkedSite = false;
    }
    const conflict = await findIdentityConflict(body.assetId, body.imei, String(device._id));
    const hw = await hardwareFields(body, String(device._id));
    if ('status' in hw) return reject(res, hw);
    // Like the model, the I/O counts are fixed at registration: a new board profile must have the same I/O.
    const currentIo = effectiveIo(device.controller);
    if (hw.profileIo && !sameIo(hw.profileIo, currentIo)) {
      return reject(res, {
        status: 409, code: 'IO_COUNTS_MISMATCH',
        message: `Board profile ${hw.profileLabel} has ${ioSummary(hw.profileIo)}, but this controller was registered with ${ioSummary(currentIo)}. Choose a profile with the same I/O, or register a new controller for this board.`,
      });
    }
    if (conflict) return reject(res, conflict);

    if (body.name !== undefined) $set.name = body.name;
    if (body.assetId !== undefined) $set['controller.assetId'] = body.assetId;
    if (body.imei !== undefined) $set['gsm.imei'] = body.imei;
    if (body.communicationType !== undefined) $set['controller.registration.communicationType'] = body.communicationType;
    // A linked site supplies the site name; a typed name applies only without one.
    if (body.siteName !== undefined && !linkedSite) {
      $set['controller.registration.siteName'] = body.siteName;
    }
    for (const key of OPTIONAL_FIELDS) {
      const value = body[key];
      if (value === undefined) continue;
      const path = key === 'description' ? 'description' : `controller.registration.${key}`;
      if (value === null) $unset[path] = ''; else $set[path] = value;
    }
    for (const [k, v] of Object.entries((hw as { set: Record<string, unknown> }).set)) $set[`controller.${k}`] = v;
    for (const k of (hw as { unset: string[] }).unset) $unset[`controller.${k}`] = '';
    if (body.latitude === null) $unset['gsm.location'] = '';
    else if (typeof body.latitude === 'number' && typeof body.longitude === 'number') {
      $set['gsm.location'] = { lat: body.latitude, lng: body.longitude };
    }
    if (!hasRegistration) {
      $set['controller.io'] = currentIo;
      $set['controller.registration.registeredBy'] = req.user._id;
      $set['controller.registration.registeredAt'] = new Date();
    }

    try {
      await NetworkDevice.updateOne(
        { _id: device._id, owner: req.user._id },
        { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) },
      );
    } catch (err: any) {
      if (err?.code === 11000) return reject(res, DUPLICATE_KEY);
      throw err;
    }
    const updated = await NetworkDevice.findOne({ _id: device._id, owner: req.user._id });
    void logActivity(req.user, 'CONTROLLER_REGISTRATION_UPDATED', 'controllers', updated?.name ?? device.name, String(device._id), {
      fields: Object.keys(body).filter((k) => (body as Record<string, unknown>)[k] !== undefined),
    });
    res.json({ controller: publicDevice(updated) });
  } catch (error) {
    console.error('updateControllerRegistration error:', error);
    res.status(500).json({ error: 'Failed to update controller' });
  }
};

/** Roles that may change alarm limits / DI alarm rules (Phase 2A). Mirrored in frontend lib/controllerAlarms.ts. */
export const ALARM_CONFIG_ROLES: readonly string[] = ['super_admin', 'admin', 'engineer'];
export const canConfigureAlarms = (role: unknown): boolean => ALARM_CONFIG_ROLES.includes(role as string);

/**
 * The alarm-relevant part of a channel configuration, in a fixed key order (for comparison and
 * the audit trail). Scaling is included: it changes the engineering value the limits apply to.
 */
export function alarmConfigOf(channels: any): { ai: Record<string, unknown>[]; di: Record<string, unknown>[] } {
  const plain = channels ? JSON.parse(JSON.stringify(channels)) : {};
  const pick = (o: any, keys: readonly string[]) => {
    const out: Record<string, unknown> = {};
    for (const k of keys) if (o?.[k] !== undefined && o?.[k] !== null) out[k] = o[k];
    return out;
  };
  return {
    ai: (Array.isArray(plain.ai) ? plain.ai : []).map((c: any) => {
      const p = pick(c, ['alarmsEnabled', 'lowLow', 'low', 'high', 'highHigh', 'deadband', 'inMin', 'inMax', 'outMin', 'outMax']);
      if (p.alarmsEnabled !== true) delete p.alarmsEnabled;   // false ≡ absent
      return p;
    }),
    di: (Array.isArray(plain.di) ? plain.di : []).map((c: any) => {
      const p = pick(c, ['alarmOnState', 'alarmSeverity', 'alarmMessage']);
      // Without an alarm state the severity and message are inert: NONE ≡ absent.
      if (p.alarmOnState !== 'HIGH' && p.alarmOnState !== 'LOW') return {};
      return p;
    }),
  };
}

const alarmRulesOnly = (cfg: ReturnType<typeof alarmConfigOf>) => ({
  ai: cfg.ai.map(({ inMin: _a, inMax: _b, outMin: _c, outMax: _d, ...rest }) => rest),
  di: cfg.di,
});
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const padTo = <T>(list: T[], n: number, fill: T) => Array.from({ length: n }, (_, i) => list[i] ?? fill);

/**
 * PUT /api/controllers/:id/channels — owner + control role. Replaces the channel configuration:
 * tags, DI state text, DO feedback DI, AI unit and linear scaling (display) and, since Phase 2A,
 * AI alarm limits / DI alarm rules. Changing alarm rules additionally requires an alarm-config
 * role (engineer / admin / super_admin); other control roles may still edit names and units as
 * long as they resend the existing alarm rules unchanged. Telemetry validation, stored values and
 * command confirmation are unaffected.
 */
export const updateControllerChannels = async (req: Request, res: Response) => {
  try {
    const parsed = channelsSchema.safeParse(req.body ?? {});
    if (!parsed.success) return validationError(res, parsed.error);
    const device = req.controllerDevice;
    const io = effectiveIo(device.controller);
    const body = parsed.data;

    for (const kind of ['di', 'do', 'ai'] as const) {
      if (body[kind].length !== io[kind]) {
        return reject(res, { status: 400, code: 'VALIDATION_ERROR', message: `${kind}: this controller has ${io[kind]} ${kind.toUpperCase()} channels; provide exactly ${io[kind]}.` });
      }
    }
    const badFeedback = body.do.findIndex((c) => c.feedbackDi !== undefined && c.feedbackDi > io.di);
    if (badFeedback >= 0) {
      return reject(res, { status: 400, code: 'VALIDATION_ERROR', message: `do.${badFeedback}.feedbackDi: this controller has only ${io.di} digital inputs.` });
    }

    // Drop undefined keys so only configured values are stored.
    const clean = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
    const channels = { di: body.di.map(clean), do: body.do.map(clean), ai: body.ai.map(clean) };

    const before = alarmConfigOf(device.controller?.channels);
    const after = alarmConfigOf(channels);
    const rulesBefore = alarmRulesOnly({ ai: padTo(before.ai, io.ai, {}), di: padTo(before.di, io.di, {}) });
    const rulesAfter = alarmRulesOnly(after);
    const alarmRulesChanged = !sameJson(rulesBefore, rulesAfter);
    if (alarmRulesChanged && !canConfigureAlarms(req.user.role)) {
      void logActivity(req.user, 'CONTROLLER_ACCESS_DENIED', 'controllers', device.name, String(device._id), {
        action: 'update_alarm_config', reason: 'role_not_permitted',
      });
      return reject(res, { status: 403, code: 'ALARM_CONFIG_FORBIDDEN', message: 'Only engineers and administrators can change alarm limits and alarm rules.' });
    }

    await NetworkDevice.updateOne({ _id: device._id, owner: req.user._id }, { $set: { 'controller.channels': channels } });
    const updated = await NetworkDevice.findOne({ _id: device._id, owner: req.user._id });
    if (updated) await controllerService.channelsUpdated(updated);
    const scaling = (cfg: typeof before) => cfg.ai.map((c) => [c.inMin, c.inMax, c.outMin, c.outMax]);
    const hasAiRules = [...rulesBefore.ai, ...rulesAfter.ai].some((c) => c.alarmsEnabled === true);
    // Scaling changes matter to alarms only when AI limits exist (the limits apply to the scaled value).
    if (alarmRulesChanged || (hasAiRules && !sameJson(scaling(before), scaling(after)))) {
      void logActivity(req.user, 'CONTROLLER_ALARM_CONFIG_CHANGED', 'controllers', updated?.name ?? device.name, String(device._id), {
        aiRules: rulesAfter.ai.filter((c) => c.alarmsEnabled === true).length,
        diRules: rulesAfter.di.filter((c) => c.alarmOnState).length,
      }, { before: { alarms: before }, after: { alarms: after } });
    }
    void logActivity(req.user, 'CONTROLLER_CHANNELS_UPDATED', 'controllers', updated?.name ?? device.name, String(device._id), {
      configured: {
        di: channels.di.filter((c) => Object.keys(c).length).length,
        do: channels.do.filter((c) => Object.keys(c).length).length,
        ai: channels.ai.filter((c) => Object.keys(c).length).length,
      },
    });
    res.json({ controller: publicDevice(updated) });
  } catch (error) {
    console.error('updateControllerChannels error:', error);
    res.status(500).json({ error: 'Failed to update channel configuration' });
  }
};

/** Roles that may change DO interlocks & permissives. Mirrored in frontend lib/controllerInterlocks.ts. */
export const INTERLOCK_CONFIG_ROLES: readonly string[] = ['super_admin', 'admin', 'engineer'];

const ruleAudit = (rules: ReturnType<typeof normalizeRules>, channels: any) =>
  rules.map((r) => ({ id: r.id, target: r.target, action: r.action, type: r.type, enabled: r.enabled, reason: r.reason, condition: describeCondition(r.condition, channels) }));

/**
 * PUT /api/controllers/:id/interlocks — owner + engineer / admin / super_admin (route-level).
 * Replaces the DO interlock & permissive rules. Channels are checked against the model's I/O.
 * Audited as CONTROLLER_INTERLOCKS_CHANGED with the rules before and after.
 */
export const updateControllerInterlocks = async (req: Request, res: Response) => {
  try {
    const parsed = interlocksSchema.safeParse(req.body ?? {});
    if (!parsed.success) return validationError(res, parsed.error);
    const device = req.controllerDevice;
    const io = effectiveIo(device.controller);
    const seen = new Set<string>();
    const rules = [];
    for (const [i, r] of parsed.data.interlocks.entries()) {
      if (Number(r.target.slice(2)) > io.do) {
        return reject(res, { status: 400, code: 'VALIDATION_ERROR', message: `interlocks.${i}.target: this controller has only ${io.do} digital outputs.` });
      }
      if (r.condition.source !== 'CRITICAL_ALARM') {
        const n = Number(r.condition.channel.slice(2));
        const max = r.condition.source === 'DI' ? io.di : io.ai;
        if (n < 1 || n > max) {
          return reject(res, { status: 400, code: 'VALIDATION_ERROR', message: `interlocks.${i}.condition.channel: this controller has ${max} ${r.condition.source} channels.` });
        }
      }
      let id = r.id && INTERLOCK_ID_REGEX.test(r.id) && !seen.has(r.id) ? r.id : crypto.randomUUID();
      while (seen.has(id)) id = crypto.randomUUID();
      seen.add(id);
      rules.push({ id, target: r.target, action: r.action, type: r.type ?? 'INTERLOCK', condition: r.condition, reason: r.reason, enabled: r.enabled ?? true });
    }

    const channels = device.controller?.channels ? JSON.parse(JSON.stringify(device.controller.channels)) : null;
    const before = ruleAudit(normalizeRules(device.controller?.interlocks), channels);
    await NetworkDevice.updateOne({ _id: device._id, owner: req.user._id }, { $set: { 'controller.interlocks': rules } });
    const updated = await NetworkDevice.findOne({ _id: device._id, owner: req.user._id });
    const after = ruleAudit(normalizeRules(rules), channels);
    void logActivity(req.user, 'CONTROLLER_INTERLOCKS_CHANGED', 'controllers', updated?.name ?? device.name, String(device._id), {
      rules: rules.length, enabled: rules.filter((r) => r.enabled).length,
    }, { before: { interlocks: before }, after: { interlocks: after } });
    res.json({ controller: publicDevice(updated) });
  } catch (error) {
    console.error('updateControllerInterlocks error:', error);
    res.status(500).json({ error: 'Failed to update interlocks' });
  }
};

// ─── Deletion ─────────────────────────────────────────────────────────────────

export interface ControllerRemoval {
  controllerId: string;
  /** Local broker: the live session was closed and the credential hash deleted (no reconnect). */
  sessionClosed: boolean;
  mqttMode: MqttMode;
  /** What still has to be done by hand (external brokers keep their own credentials). */
  brokerNote: string;
}

/**
 * Removes a 4G controller. Shared by DELETE /api/controllers/:id and the legacy
 * DELETE /api/network-devices/:id so both clean up identically:
 *  - deletes the NetworkDevice (and with it the MQTT password hash → logins are refused);
 *  - cancels open commands and closes the live local-broker session;
 *  - tells the controller's room (registry / detail pages) and empties it;
 *  - keeps command records (append-only audit) and telemetry history (expires by its 30-day TTL);
 *  - writes CONTROLLER_DELETED to the ActivityLog (user + time are recorded by logActivity).
 */
export async function removeControllerDevice(device: any, user: any, app: any): Promise<ControllerRemoval> {
  const deviceId = String(device._id);
  const controllerId: string = device.controller.controllerId;
  await NetworkDevice.deleteOne({ _id: device._id });
  const { sessionClosed } = await controllerService.cancelForDeletedDevice(deviceId, controllerId);
  await controllerAlarmEngine.closeForDeletedDevice(deviceId);

  const io = app?.get?.('io');
  if (io) {
    const room = controllerRoom(deviceId);
    io.to(room).emit('controllerDeleted', { deviceId });
    io.in(room).socketsLeave(room);
  }

  const mode = mqttMode();
  const ownerId = String(device.owner ?? '');
  void logActivity(user, 'CONTROLLER_DELETED', 'controllers', device.name, deviceId, {
    controllerId,
    ...(device.controller.assetId ? { assetId: device.controller.assetId } : {}),
    ownerId,
    deletedOwnController: ownerId === String(user?._id),
    sessionClosed,
    mqttMode: mode,
  });

  const brokerNote = mode === 'local'
    ? 'MQTT access revoked: the credential was deleted and any live session was closed.'
    : mode === 'cloud'
      ? `Also delete the "${controllerId}" credential and its permissions on the external broker (e.g. HiveMQ Cloud Access Management).`
      : `Also deactivate and delete the "${controllerId}" Thing certificate and policy in AWS IoT Core.`;
  return { controllerId, sessionClosed, mqttMode: mode, brokerNote };
}

/**
 * DELETE /api/controllers/:id — admin / super_admin only, any owner (requireControllerAdmin +
 * loadControllerForAdmin). Not found → 404.
 */
export const deleteController = async (req: Request, res: Response) => {
  try {
    const device = req.controllerDevice;
    const removal = await removeControllerDevice(device, req.user, req.app);
    res.json({ message: 'Controller deleted', deviceId: String(device._id), ...removal });
  } catch (error) {
    console.error('deleteController error:', error);
    res.status(500).json({ error: 'Failed to delete controller' });
  }
};

/** GET /api/controllers/:id */
export const getController =async (req: Request, res: Response) => {
  try {
    const device = req.controllerDevice;
    const pending = await ControllerCommand.find({ device: device._id, status: { $in: OPEN_COMMAND_STATUSES } })
      .sort({ createdAt: -1 }).limit(20);
    res.json({
      controller: publicDevice(device),
      live: controllerService.snapshot(device),
      topics: { state: stateTopic(device.controller.controllerId), command: commandTopic(device.controller.controllerId) },
      mqttMode: mqttMode(),
      pendingCommands: pending.map(publicCommand),
      thresholds: THRESHOLDS,
      ...controllerFeatureFlags(),
    });
  } catch (error) {
    console.error('getController error:', error);
    res.status(500).json({ error: 'Failed to load controller' });
  }
};

/** POST /api/controllers/:id/commands — owner + control role, rate limited, flag-gated. */
export const issueControllerCommand = async (req: Request, res: Response) => {
  const device = req.controllerDevice;
  const parsed = commandSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid command', message: zodMessage(parsed.error), code: 'VALIDATION_ERROR' });
  }
  try {
    const { command, duplicate } = await controllerService.issueCommand({
      device,
      issuedBy: String(req.user._id),
      channel: parsed.data.channel,
      value: parsed.data.value,
      clientRequestId: parsed.data.clientRequestId,
    });
    if (!duplicate) {
      void logActivity(req.user, 'CONTROLLER_COMMAND_ISSUED', 'controllers', device.name, String(device._id), {
        commandId: command.commandId, channel: command.channel, requestedValue: command.requestedValue, status: command.status,
      });
    }
    // 202: accepted for delivery — NOT confirmed. Confirmation comes only from telemetry.
    res.status(duplicate ? 200 : 202).json({
      command,
      duplicate,
      message: command.status === 'SENT'
        ? 'Command sent to the broker; awaiting confirmation from controller telemetry.'
        : `Command ${command.status.toLowerCase()}.`,
    });
  } catch (error) {
    if (error instanceof ControllerServiceError) {
      const interlocks = Array.isArray(error.details?.interlocks) ? error.details.interlocks as Array<Record<string, unknown>> : null;
      void logActivity(req.user, 'CONTROLLER_COMMAND_BLOCKED', 'controllers', device.name, String(device._id), {
        code: error.code, channel: parsed.data.channel,
        ...(typeof parsed.data.value === 'number' || typeof parsed.data.value === 'boolean' ? { requestedValue: Number(parsed.data.value) } : {}),
        ...(interlocks ? { interlocks: interlocks.map((h) => ({ id: h.id, reason: h.reason, condition: h.condition, observed: h.observed, failSafe: h.failSafe })) } : {}),
      });
      return res.status(error.status).json({ error: error.message, message: error.message, code: error.code, ...(error.details ?? {}) });
    }
    console.error('issueControllerCommand error:', error);
    res.status(500).json({ error: 'Failed to issue command' });
  }
};

/** GET /api/controllers/:id/commands?limit=50 */
export const listControllerCommands = async (req: Request, res: Response) => {
  try {
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '50'), 10) || 50, 1), 200);
    const commands = await ControllerCommand.find({ device: req.controllerDevice._id }).sort({ createdAt: -1 }).limit(limit);
    res.json({ commands: commands.map(publicCommand) });
  } catch (error) {
    console.error('listControllerCommands error:', error);
    res.status(500).json({ error: 'Failed to list commands' });
  }
};

/** GET /api/controllers/:id/telemetry?from&to&limit */
export const getControllerTelemetry = async (req: Request, res: Response) => {
  try {
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '500'), 10) || 500, 1), 2000);
    const filter: Record<string, any> = { device: req.controllerDevice._id };
    const range: Record<string, Date> = {};
    for (const key of ['from', 'to'] as const) {
      const raw = req.query[key];
      if (raw === undefined) continue;
      const date = new Date(String(raw));
      if (Number.isNaN(date.getTime())) return res.status(400).json({ error: `Invalid ${key} date`, code: 'VALIDATION_ERROR' });
      range[key === 'from' ? '$gte' : '$lte'] = date;
    }
    if (Object.keys(range).length) filter.ts = range;
    const rows = await ControllerTelemetry.find(filter, { _id: 0, ts: 1, di: 1, do: 1, aiV: 1, aoV: 1, uptimeS: 1, reason: 1 })
      .sort({ ts: -1 }).limit(limit);
    res.json({ samples: rows, retentionDays: HISTORY_RETENTION_DAYS });
  } catch (error) {
    console.error('getControllerTelemetry error:', error);
    res.status(500).json({ error: 'Failed to load telemetry history' });
  }
};

/** POST /api/controllers/:id/credentials/rotate — owner + control role, rate limited. */
export const rotateControllerCredentials = async (req: Request, res: Response) => {
  try {
    const mode = mqttMode();
    if (mode === 'aws') {
      return res.status(400).json({
        error: 'Not applicable',
        message: 'AWS IoT mode uses X.509 certificates. Rotate the certificate in AWS IoT instead.',
        code: 'NOT_APPLICABLE',
      });
    }
    const device = req.controllerDevice;
    // Registered controllers (D3.1) start without credentials: the first call ISSUES them.
    const firstIssue = !device.controller.credentialsIssuedAt;
    const password = generateMqttPassword();
    const mqttPasswordHash = await hashSecret(password);
    await NetworkDevice.updateOne(
      { _id: device._id, owner: req.user._id },
      { $set: {
        'controller.mqttPasswordHash': mqttPasswordHash,
        [firstIssue ? 'controller.credentialsIssuedAt' : 'controller.credentialsRotatedAt']: new Date(),
        // Manual (single-device) provisioning: the credential is issued here, not by bootstrap.
        'controller.provisioningStatus': 'PROVISIONED',
        'controller.provisionedAt': new Date(),
        'controller.provisioningArmedUntil': null,
        'controller.recoveryRequestedAt': null,
      } }
    );
    const controllerId = device.controller.controllerId;
    void logActivity(req.user, firstIssue ? 'CONTROLLER_CREDENTIALS_ISSUED' : 'CONTROLLER_CREDENTIALS_ROTATED', 'controllers', device.name, String(device._id), {
      controllerId, mqttMode: mode,
    });
    noStore(res);
    let note: string;
    if (firstIssue) {
      note = mode === 'local'
        ? 'The local broker accepts this controller with these credentials from now on.'
        : 'Create this credential on the external broker with only the permissions listed. It is not active until you do.';
    } else {
      note = mode === 'local'
        ? 'The local broker now refuses new connections using the previous password. A session that is already connected stays connected until it reconnects.'
        : 'Update this credential on the external broker; the old one stays valid there until you change it.';
    }
    res.json({
      credentials: { username: controllerId, clientId: controllerId, password, shownOnce: true },
      firstIssue,
      broker: brokerProvisioning(mode, controllerId),
      note,
    });
  } catch (error) {
    console.error('rotateControllerCredentials error:', error);
    res.status(500).json({ error: 'Failed to rotate credentials' });
  }
};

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
import { z } from 'zod';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand, OPEN_COMMAND_STATUSES } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import {
  CONTROLLER_MODELS, CONTROLLER_MODEL_CATALOG, AO_MAX_V, AO_MIN_V, AO_CONFIRM_TOLERANCE_V, COMMAND_TIMEOUT_MS,
  LIVE_MAX_AGE_MS, OFFLINE_AFTER_MS, HISTORY_INTERVAL_MS, HISTORY_RETENTION_DAYS,
  ASSET_ID_REGEX, commandTopic, stateTopic, ioConfigForModel, isValidImei, normalizeAssetId,
} from '../services/controllerProtocol';
import { User } from '../models/User';
import { generateControllerId, generateMqttPassword, hashSecret } from '../services/controllerCredentials';
import { controllerService, ControllerServiceError, publicCommand } from '../services/controllerService';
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
const optionalOnCreate = <T extends z.ZodType>(s: T) => z.preprocess(blankToUndefined, s.optional());
/** Update: omitted = unchanged; null or blank = cleared. */
const clearable = <T extends z.ZodType>(s: T) => z.preprocess(blankToNull, z.union([z.null(), s]).optional());

const registerSchema = z.object({
  name: fieldSchemas.name,
  assetId: fieldSchemas.assetId,
  model: fieldSchemas.model,
  communicationType: fieldSchemas.communicationType,
  imei: fieldSchemas.imei,
  project: fieldSchemas.project,
  siteName: fieldSchemas.siteName,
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
});

// The model (and therefore IO configuration) is immutable after registration.
const updateSchema = z.object({
  name: fieldSchemas.name.optional(),
  assetId: fieldSchemas.assetId.optional(),
  communicationType: fieldSchemas.communicationType.optional(),
  imei: fieldSchemas.imei.optional(),
  project: fieldSchemas.project.optional(),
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
  });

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

/** GET /api/controllers — the authenticated user's controllers only. */
export const listControllers = async (req: Request, res: Response) => {
  try {
    const devices = await NetworkDevice.find({ owner: req.user._id, 'controller.controllerId': { $exists: true } })
      .sort({ createdAt: -1 });
    res.json({
      controllers: devices.map((d: any) => ({ device: publicDevice(d), live: controllerService.snapshot(d) })),
      thresholds: THRESHOLDS,
    });
  } catch (error) {
    console.error('listControllers error:', error);
    res.status(500).json({ error: 'Failed to list controllers' });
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

const DUPLICATE_KEY: Rejection = { status: 409, code: 'DUPLICATE', message: 'This Controller ID or IMEI is already registered.' };
const reject = (res: Response, r: Rejection) => res.status(r.status).json({ error: r.message, message: r.message, code: r.code });
const validationError = (res: Response, err: z.ZodError) =>
  res.status(400).json({ error: 'Invalid request', message: zodMessage(err), code: 'VALIDATION_ERROR' });

/** GET /api/controllers/catalog — supported models and their fixed IO capability. */
export const getControllerCatalog = (_req: Request, res: Response) => {
  res.json({
    models: CONTROLLER_MODELS.map((id) => ({ id, label: CONTROLLER_MODEL_CATALOG[id].label, io: ioConfigForModel(id) })),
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
 * issued (POST /:id/credentials/rotate), the broker refuses the controller (no hash to verify).
 */
export const registerController = async (req: Request, res: Response) => {
  try {
    const parsed = registerSchema.safeParse(req.body ?? {});
    if (!parsed.success) return validationError(res, parsed.error);
    const body = parsed.data;

    const project = await resolveProject(req.user, body.project);
    if ('status' in project) return reject(res, project);
    const conflict = await findIdentityConflict(body.assetId, body.imei);
    if (conflict) return reject(res, conflict);

    const registration: Record<string, unknown> = {
      communicationType: body.communicationType,
      project: project.project,
      siteName: body.siteName,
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
            io: ioConfigForModel(body.model),
            registration,
            rejectedTelemetryCount: 0,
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
      assetId: body.assetId, model: body.model, project: project.project,
    });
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
      const missing = (['assetId', 'imei', 'communicationType', 'project', 'siteName'] as const).filter((k) => body[k] === undefined);
      if (missing.length) {
        return reject(res, { status: 400, code: 'REGISTRATION_INCOMPLETE', message: `This controller is not registered yet. Also provide: ${missing.join(', ')}.` });
      }
    }

    const $set: Record<string, unknown> = {};
    const $unset: Record<string, ''> = {};

    if (body.project !== undefined) {
      const project = await resolveProject(req.user, body.project);
      if ('status' in project) return reject(res, project);
      $set['controller.registration.project'] = project.project;
    }
    const conflict = await findIdentityConflict(body.assetId, body.imei, String(device._id));
    if (conflict) return reject(res, conflict);

    if (body.name !== undefined) $set.name = body.name;
    if (body.assetId !== undefined) $set['controller.assetId'] = body.assetId;
    if (body.imei !== undefined) $set['gsm.imei'] = body.imei;
    if (body.communicationType !== undefined) $set['controller.registration.communicationType'] = body.communicationType;
    if (body.siteName !== undefined) $set['controller.registration.siteName'] = body.siteName;
    for (const key of OPTIONAL_FIELDS) {
      const value = body[key];
      if (value === undefined) continue;
      const path = key === 'description' ? 'description' : `controller.registration.${key}`;
      if (value === null) $unset[path] = ''; else $set[path] = value;
    }
    if (body.latitude === null) $unset['gsm.location'] = '';
    else if (typeof body.latitude === 'number' && typeof body.longitude === 'number') {
      $set['gsm.location'] = { lat: body.latitude, lng: body.longitude };
    }
    if (!hasRegistration) {
      $set['controller.io'] = ioConfigForModel(device.controller.model);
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

/** GET /api/controllers/:id */
export const getController = async (req: Request, res: Response) => {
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
      void logActivity(req.user, 'CONTROLLER_COMMAND_BLOCKED', 'controllers', device.name, String(device._id), {
        code: error.code, channel: parsed.data.channel,
      });
      return res.status(error.status).json({ error: error.message, code: error.code });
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

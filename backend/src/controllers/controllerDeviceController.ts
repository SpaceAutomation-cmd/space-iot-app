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
  CONTROLLER_MODELS, AO_MAX_V, AO_MIN_V, AO_CONFIRM_TOLERANCE_V, COMMAND_TIMEOUT_MS,
  LIVE_MAX_AGE_MS, OFFLINE_AFTER_MS, HISTORY_INTERVAL_MS, HISTORY_RETENTION_DAYS,
  commandTopic, stateTopic,
} from '../services/controllerProtocol';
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

const provisionSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).optional(),
  model: z.enum(CONTROLLER_MODELS).default('io-4di4do-2ai2ao'),
  tags: z.array(z.string().trim().min(1).max(30)).max(10).optional(),
  gsm: z.object({
    imei: z.string().regex(/^\d{15}$/, 'IMEI must be 15 digits').optional(),
    iccid: z.string().regex(/^\d{18,22}$/, 'ICCID must be 18–22 digits').optional(),
    apn: z.string().trim().max(64).optional(),
    networkType: z.enum(['2G', '3G', '4G', 'LTE']).optional(),
  }).strict().optional(),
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

function brokerHints(mode: MqttMode) {
  const port = Number(process.env.CONTROLLER_MQTT_PUBLIC_PORT);
  return {
    host: process.env.CONTROLLER_MQTT_PUBLIC_HOST || null,
    port: Number.isInteger(port) && port > 0 ? port : mode === 'local' ? Number(process.env.MQTT_PORT) || 1883 : 8883,
    tls: mode !== 'local',
  };
}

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

function firmwareConfig(mode: MqttMode, controllerId: string) {
  return {
    MQTT_CLIENT_ID: controllerId,
    MQTT_ROOT: `controllers/${controllerId}`,
    stateTopic: stateTopic(controllerId),
    commandTopic: commandTopic(controllerId),
    broker: brokerHints(mode),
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

/** POST /api/controllers — provision a controller (owner + control role). */
export const provisionController = async (req: Request, res: Response) => {
  try {
    const parsed = provisionSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: 'Invalid request', message: zodMessage(parsed.error), code: 'VALIDATION_ERROR' });
    const body = parsed.data;
    const mode = mqttMode();

    // AWS IoT authenticates with certificates — never issue a password there.
    const password = mode === 'aws' ? null : generateMqttPassword();
    const mqttPasswordHash = password ? await hashSecret(password) : undefined;

    let device: any = null;
    for (let attempt = 0; attempt < 3 && !device; attempt++) {
      const controllerId = generateControllerId();
      try {
        device = await NetworkDevice.create({
          name: body.name,
          description: body.description,
          protocol: 'gsm',
          status: 'provisioning',
          owner: req.user._id,
          tags: body.tags ?? [],
          gsm: body.gsm,
          controller: {
            controllerId,
            model: body.model,
            ...(mqttPasswordHash ? { mqttPasswordHash } : {}),
            credentialsIssuedAt: new Date(),
            rejectedTelemetryCount: 0,
          },
        });
      } catch (err: any) {
        if (err?.code !== 11000) throw err; // retry only on (astronomically unlikely) ID collision
      }
    }
    if (!device) return res.status(500).json({ error: 'Could not allocate a unique controller ID' });

    const controllerId = device.controller.controllerId;
    void logActivity(req.user, 'CONTROLLER_PROVISIONED', 'controllers', device.name, String(device._id), {
      controllerId, model: body.model, mqttMode: mode,
    });

    noStore(res);
    res.status(201).json({
      controller: publicDevice(device),
      provisioning: {
        credentials: password
          ? { username: controllerId, clientId: controllerId, password, shownOnce: true }
          : null,
        firmwareConfig: firmwareConfig(mode, controllerId),
        broker: brokerProvisioning(mode, controllerId),
      },
    });
  } catch (error) {
    console.error('provisionController error:', error);
    res.status(500).json({ error: 'Failed to provision controller' });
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
    const password = generateMqttPassword();
    const mqttPasswordHash = await hashSecret(password);
    await NetworkDevice.updateOne(
      { _id: device._id, owner: req.user._id },
      { $set: { 'controller.mqttPasswordHash': mqttPasswordHash, 'controller.credentialsRotatedAt': new Date() } }
    );
    const controllerId = device.controller.controllerId;
    void logActivity(req.user, 'CONTROLLER_CREDENTIALS_ROTATED', 'controllers', device.name, String(device._id), {
      controllerId, mqttMode: mode,
    });
    noStore(res);
    res.json({
      credentials: { username: controllerId, clientId: controllerId, password, shownOnce: true },
      broker: brokerProvisioning(mode, controllerId),
      note: mode === 'local'
        ? 'The local broker now refuses new connections using the previous password. A session that is already connected stays connected until it reconnects.'
        : 'Update this credential on the external broker; the old one stays valid there until you change it.',
    });
  } catch (error) {
    console.error('rotateControllerCredentials error:', error);
    res.status(500).json({ error: 'Failed to rotate credentials' });
  }
};

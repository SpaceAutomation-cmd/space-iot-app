import { Request, Response } from 'express';
import {
  GroundCommandError, GroundMonitoringService, groundMonitoringService, normalizeSiteTopic, validateGroundCommand,
} from '../services/groundMonitoringMqttService';
import { logActivity } from '../utils/logActivity';

/**
 * /api/ground-monitoring — live GLT500T controllers on the private HiveMQ Cloud broker
 * (services/groundMonitoringMqttService.ts). Called by the authenticated SCADA wrapper
 * (app/scada/ground-monitoring/page.tsx), never by the sandboxed dashboard.
 *
 *   GET  /status?topic={prefix}/{siteId}   broker state, known sites, and the site's cached state
 *   POST /command { topic, command: 'WIRE' | 'CORRECTION', value }   engineer / admin / super_admin
 */

let service: GroundMonitoringService = groundMonitoringService;
/** Test hook: route handlers use this instance. */
export function setGroundMonitoringService(s: GroundMonitoringService): void { service = s; }
/** The live instance in use (Reports › Groundwater Monitoring merges its known sites). */
export function getGroundMonitoringService(): GroundMonitoringService { return service; }

export function getGroundStatus(req: Request, res: Response) {
  const broker = service.brokerInfo();
  const sites = service.knownSites();
  const raw = req.query.topic;
  if (raw === undefined || raw === '') return res.json({ broker, sites });
  const site = normalizeSiteTopic(raw, service.prefix);
  if (!site) {
    return res.status(400).json({ error: 'Invalid topic', message: `topic must be ${service.prefix}/<siteId> (letters, digits, ".", "_", "-").`, code: 'TOPIC_INVALID' });
  }
  return res.json({ broker, sites, topic: site.siteTopic, ...service.snapshot(site.siteTopic) });
}

export async function sendGroundCommand(req: Request, res: Response) {
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body as Record<string, unknown> : {};
  const unknownKeys = Object.keys(body).filter((k) => !['topic', 'command', 'value'].includes(k));
  if (unknownKeys.length) {
    return res.status(400).json({ error: 'Invalid command', message: `Unexpected field(s): ${unknownKeys.join(', ')}.`, code: 'COMMAND_INVALID' });
  }
  const site = normalizeSiteTopic(body.topic, service.prefix);
  if (!site) {
    return res.status(400).json({ error: 'Invalid topic', message: `topic must be ${service.prefix}/<siteId>.`, code: 'TOPIC_INVALID' });
  }
  const v = validateGroundCommand(body.command, body.value);
  if (!v.ok) return res.status(400).json({ error: 'Invalid command', message: v.message, code: v.code });

  try {
    const sent = await service.sendCommand(site.siteTopic, v, req.user!);
    void logActivity(req.user!, 'GROUND_COMMAND_SENT', 'ground_monitoring', site.siteTopic, undefined, {
      commandId: sent.commandId, key: v.key, value: v.value, payload: sent.payload, topic: sent.topic, qos: 1, retain: false,
    });
    return res.status(202).json({ ok: true, ...sent, key: v.key, value: v.value });
  } catch (err) {
    const code = err instanceof GroundCommandError ? err.code : 'PUBLISH_FAILED';
    void logActivity(req.user!, 'GROUND_COMMAND_FAILED', 'ground_monitoring', site.siteTopic, undefined, { key: v.key, value: v.value, code });
    return res.status(503).json({
      error: 'Command not sent',
      message: code === 'BROKER_UNAVAILABLE' ? 'The Ground Monitoring broker is not connected. Try again when it is back.' : 'The broker did not accept the command.',
      code,
    });
  }
}

import { Request, Response } from 'express';
import {
  GroundCommandError, GroundMonitoringService, groundMonitoringService, normalizeSiteTopic, validateGroundCommand,
} from '../services/groundMonitoringMqttService';
import { logActivity } from '../utils/logActivity';
import { accessibleGroundSiteTopics, canAccessGroundSite } from '../services/groundSiteAccess';

/**
 * /api/ground-monitoring — live GLT500T controllers on the private HiveMQ Cloud broker
 * (services/groundMonitoringMqttService.ts). Called by the authenticated SCADA wrapper
 * (app/scada/ground-monitoring/page.tsx), never by the sandboxed dashboard.
 *
 *   GET  /status?topic={prefix}/{siteId}   broker state, known sites, and the site's cached state
 *   POST /command { topic, command: 'AIR_CAL' | 'WIRE' | 'CASING' | 'CORRECTION', value }   engineer / admin / super_admin
 *
 * Both are scoped to the caller's sites (services/groundSiteAccess.ts): a site outside the caller's
 * scope answers 404 SITE_NOT_FOUND, like an unknown one.
 */

let service: GroundMonitoringService = groundMonitoringService;
/** Test hook: route handlers use this instance. */
export function setGroundMonitoringService(s: GroundMonitoringService): void { service = s; }
/** The live instance in use (Reports › Groundwater Monitoring merges its known sites). */
export function getGroundMonitoringService(): GroundMonitoringService { return service; }

const siteNotFound = (res: Response) => res.status(404).json({ error: 'Site not found', message: 'No such Ground Monitoring site.', code: 'SITE_NOT_FOUND' });

export async function getGroundStatus(req: Request, res: Response) {
  try {
    const broker = service.brokerInfo();
    const scope = await accessibleGroundSiteTopics(req.user);
    const sites = service.knownSites().filter((s) => scope === null || scope.has(s.siteTopic));
    const raw = req.query.topic;
    if (raw === undefined || raw === '') return res.json({ broker, sites });
    const site = normalizeSiteTopic(raw, service.prefix);
    if (!site) {
      return res.status(400).json({ error: 'Invalid topic', message: `topic must be ${service.prefix}/<siteId> (letters, digits, ".", "_", "-").`, code: 'TOPIC_INVALID' });
    }
    if (!service.accepts(site.siteTopic) || (scope !== null && !scope.has(site.siteTopic))) return siteNotFound(res);
    return res.json({ broker, sites, topic: site.siteTopic, ...service.snapshot(site.siteTopic) });
  } catch (error) {
    console.error('getGroundStatus error:', error);
    return res.status(500).json({ error: 'Failed to load Ground Monitoring status' });
  }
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
  if (!service.accepts(site.siteTopic) || !(await canAccessGroundSite(req.user, site.siteTopic))) {
    void logActivity(req.user!, 'GROUND_COMMAND_DENIED', 'ground_monitoring', site.siteTopic, undefined, { key: v.key, reason: 'site_not_in_scope' });
    return siteNotFound(res);
  }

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

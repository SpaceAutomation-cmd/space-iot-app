import type { Request, Response } from 'express';
import { controllerFeatureFlags } from '../services/controllerService';

export interface HealthDeps {
  environment: string;
  databaseConnected: () => boolean;
  mqttConnected: () => boolean;
}

/**
 * GET /api/health — liveness for Railway / load balancers (mounted before CORS: no Origin header),
 * plus the 4G controller switches the SCADA screens explain (audit P1-7). Booleans only: never broker
 * URLs, credentials or other configuration values.
 */
export function healthHandler(deps: HealthDeps) {
  return (_req: Request, res: Response) => {
    let mqtt = false;
    try { mqtt = deps.mqttConnected(); } catch { mqtt = false; }
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      environment: deps.environment,
      services: {
        database: deps.databaseConnected() ? 'connected' : 'disconnected',
        mqtt: mqtt ? 'connected' : 'disconnected',
      },
      controllers: controllerFeatureFlags(),
      version: process.env.npm_package_version || '1.0.0',
    });
  };
}

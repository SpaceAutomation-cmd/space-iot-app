import type { Request, Response } from 'express';
import { controllerFeatureFlags } from '../services/controllerService';

export interface HealthDeps {
  environment: string;
  databaseConnected: () => boolean;
  mqttConnected: () => boolean;
}

/**
 * GET /api/health — health for Railway / load balancers (mounted before CORS: no Origin header):
 * 200 when MongoDB is connected, 503 otherwise (same body),
 * plus the 4G controller switches the SCADA screens explain (audit P1-7). Booleans only: never broker
 * URLs, credentials or other configuration values.
 */
export function healthHandler(deps: HealthDeps) {
  return (_req: Request, res: Response) => {
    let mqtt = false;
    try { mqtt = deps.mqttConnected(); } catch { mqtt = false; }
    let database = false;
    try { database = deps.databaseConnected(); } catch { database = false; }
    // OPS-04: without MongoDB the API cannot serve anything, so the platform health check must fail
    // (503) and route traffic away / restart the instance. The body keeps the same shape. A broker
    // outage alone stays 200: the API still works and the screens explain the broker state.
    res.status(database ? 200 : 503).json({
      status: database ? 'ok' : 'unavailable',
      timestamp: new Date().toISOString(),
      environment: deps.environment,
      services: {
        database: database ? 'connected' : 'disconnected',
        mqtt: mqtt ? 'connected' : 'disconnected',
      },
      controllers: controllerFeatureFlags(),
      version: process.env.npm_package_version || '1.0.0',
    });
  };
}

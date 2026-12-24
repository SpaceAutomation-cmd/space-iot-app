/**
 * Batch 3 — realtime and deploy config:
 *  - P1-7  controllerMqttSubscribe / controllerCommandsEnabled: read-only booleans in GET /api/health
 *          and in the controller list / detail responses (real router over HTTP, in-memory models);
 *  - P3    Socket.IO CORS uses the same origin check as the Express API (decision table + a real
 *          Socket.IO polling handshake);
 *  - P2-4  one payload shape per realtime event (utils/realtimeEvents.ts) and the emit sites.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import { readFileSync } from 'fs';
import express from 'express';
import { Server } from 'socket.io';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
delete process.env.CONTROLLER_COMMANDS_ENABLED;
delete process.env.CONTROLLER_MQTT_SUBSCRIBE;
process.env.MQTT_MODE = 'local';

import controllerRoutes from '../routes/controllerRoutes';
import { healthHandler } from '../routes/health';
import { User } from '../models/User';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import { ActivityLog } from '../models/ActivityLog';
import { signAccessToken } from '../utils/tokens';
import { controllerService, controllerFeatureFlags } from '../services/controllerService';
import { createCorsOriginCheck, socketCorsOptions } from '../utils/corsPolicy';
import { controlAckEvent, deviceDataEvent, deviceTelemetryEvent, manifoldOnlineEvent } from '../utils/realtimeEvents';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const users = memoryCollection();
const devices = memoryCollection([['controller.controllerId']]);
const commands = memoryCollection([['commandId']]);
const history = memoryCollection();
const logs = memoryCollection();
const restores: Array<() => void> = [];
let server: http.Server;
let base = '';
let owner: any;
let ctrl: any;

/** Sets (value) or clears (undefined) the two controller switches. */
function setSwitches(subscribe: string | undefined, commandsOn: string | undefined) {
  if (subscribe === undefined) delete process.env.CONTROLLER_MQTT_SUBSCRIBE; else process.env.CONTROLLER_MQTT_SUBSCRIBE = subscribe;
  if (commandsOn === undefined) delete process.env.CONTROLLER_COMMANDS_ENABLED; else process.env.CONTROLLER_COMMANDS_ENABLED = commandsOn;
}

async function call(pathname: string, user?: any) {
  const headers: Record<string, string> = {};
  if (user) headers.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${pathname}`, { headers });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
}

const listen = async (app: http.RequestListener | express.Express) => {
  const srv = http.createServer(app as http.RequestListener);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { srv, url: `http://127.0.0.1:${(srv.address() as any).port}` };
};
const close = (srv: http.Server) => new Promise<void>((r) => srv.close(() => r()));

before(async () => {
  restores.push(
    installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands),
    installStubs(ControllerTelemetry, history), installStubs(ActivityLog, logs),
  );
  controllerService.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined });
  owner = await seed(users, { name: 'eng', email: `eng-${crypto.randomBytes(3).toString('hex')}@example.com`, role: 'engineer', isActive: true, authProvider: 'google' });
  ctrl = await seed(devices, {
    owner: owner._id, name: 'ctrl flags', protocol: 'gsm', status: 'online', tags: [],
    controller: { controllerId: 'c4g-4444444444444444', model: 'io-4di4do-2ai2ao', mqttPasswordHash: 'scrypt$16384$8$1$c2FsdA==$aGFzaA==', credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0, lastTelemetryAt: new Date() },
  });
  const app = express();
  app.use(express.json());
  app.use('/api/controllers', controllerRoutes);
  ({ srv: server, url: base } = await listen(app));
});

after(async () => {
  await close(server);
  controllerService.reset();
  restores.forEach((r) => r());
  setSwitches(undefined, undefined);
  delete process.env.MQTT_MODE;
});

// ─── P1-7: the flags ──────────────────────────────────────────────────────────

describe('P1-7 — controllerFeatureFlags()', () => {
  test('external broker, nothing configured: both off', () => {
    controllerService.setPresenceSupported(false);
    setSwitches(undefined, undefined);
    assert.deepEqual(controllerFeatureFlags(), { controllerMqttSubscribe: false, controllerCommandsEnabled: false });
  });

  test('each switch turns on only with the exact string "true"', () => {
    controllerService.setPresenceSupported(false);
    for (const v of ['1', 'TRUE', 'yes', ' true', '']) {
      setSwitches(v, v);
      assert.deepEqual(controllerFeatureFlags(), { controllerMqttSubscribe: false, controllerCommandsEnabled: false }, JSON.stringify(v));
    }
    setSwitches('true', undefined);
    assert.deepEqual(controllerFeatureFlags(), { controllerMqttSubscribe: true, controllerCommandsEnabled: false });
    setSwitches(undefined, 'true');
    assert.deepEqual(controllerFeatureFlags(), { controllerMqttSubscribe: false, controllerCommandsEnabled: true });
    setSwitches(undefined, undefined);
  });

  test('the in-process broker sees every publish, so it counts as subscribed', () => {
    controllerService.setPresenceSupported(true);
    setSwitches(undefined, undefined);
    assert.equal(controllerFeatureFlags().controllerMqttSubscribe, true);
    assert.equal(controllerFeatureFlags().controllerCommandsEnabled, false);
    controllerService.setPresenceSupported(false);
  });
});

describe('P1-7 — GET /api/health exposes the flags (booleans only)', () => {
  const SENTINELS = { MQTT_PASSWORD: 'sentinel-mqtt-password-7f3a', MQTT_BROKER_URL: 'mqtts://sentinel-broker.example:8883', MQTT_USERNAME: 'sentinel-user-91c2' };

  const withHealth = async (deps: Parameters<typeof healthHandler>[0], fn: (url: string) => Promise<void>) => {
    const app = express();
    app.get('/api/health', healthHandler(deps));
    const { srv, url } = await listen(app);
    try { await fn(url); } finally { await close(srv); }
  };

  test('reports both switches, follows the environment, leaks no configuration value', async () => {
    Object.assign(process.env, SENTINELS);
    try {
      await withHealth({ environment: 'test', databaseConnected: () => true, mqttConnected: () => true }, async (url) => {
        controllerService.setPresenceSupported(false);
        setSwitches(undefined, undefined);
        let r = await fetch(`${url}/api/health`);
        assert.equal(r.status, 200);
        let body = await r.json() as any;
        assert.equal(body.status, 'ok');
        assert.deepEqual(body.services, { database: 'connected', mqtt: 'connected' });
        assert.deepEqual(body.controllers, { controllerMqttSubscribe: false, controllerCommandsEnabled: false });

        setSwitches('true', 'true');
        r = await fetch(`${url}/api/health`);
        const text = await r.text();
        body = JSON.parse(text);
        assert.deepEqual(body.controllers, { controllerMqttSubscribe: true, controllerCommandsEnabled: true });
        assert.deepEqual(Object.keys(body.controllers).sort(), ['controllerCommandsEnabled', 'controllerMqttSubscribe']);
        for (const secret of [...Object.values(SENTINELS), process.env.JWT_SECRET as string]) {
          assert.ok(!text.includes(secret), 'no configuration value in the health response');
        }
        assert.ok(!/CONTROLLER_|MQTT_|password|secret/i.test(text), 'no env names or secrets');
      });
    } finally {
      for (const k of Object.keys(SENTINELS)) delete process.env[k];
      setSwitches(undefined, undefined);
    }
  });

  test('a failing broker probe reads as disconnected; health still answers (503 while the DB is down, OPS-04)', async () => {
    await withHealth({ environment: 'test', databaseConnected: () => false, mqttConnected: () => { throw new Error('probe'); } }, async (url) => {
      const r = await fetch(`${url}/api/health`);
      assert.equal(r.status, 503);
      const body = await r.json() as any;
      assert.deepEqual(body.services, { database: 'disconnected', mqtt: 'disconnected' });
      assert.equal(typeof body.controllers.controllerMqttSubscribe, 'boolean');
    });
  });
});

describe('P1-7 — controller list and detail carry the flags', () => {
  test('GET /api/controllers and GET /api/controllers/:id', async () => {
    controllerService.setPresenceSupported(false);
    setSwitches(undefined, undefined);
    let list = await call('/api/controllers', owner);
    assert.equal(list.status, 200, list.text);
    assert.equal(list.json.controllers.length, 1);
    assert.equal(list.json.controllerMqttSubscribe, false);
    assert.equal(list.json.controllerCommandsEnabled, false);
    let detail = await call(`/api/controllers/${ctrl._id}`, owner);
    assert.equal(detail.status, 200, detail.text);
    assert.equal(detail.json.controllerMqttSubscribe, false);
    assert.equal(detail.json.controllerCommandsEnabled, false);

    setSwitches('true', 'true');
    list = await call('/api/controllers', owner);
    assert.equal(list.json.controllerMqttSubscribe, true);
    assert.equal(list.json.controllerCommandsEnabled, true);
    detail = await call(`/api/controllers/${ctrl._id}`, owner);
    assert.equal(detail.json.controllerMqttSubscribe, true);
    assert.equal(detail.json.controllerCommandsEnabled, true);
    setSwitches(undefined, undefined);

    // The local broker counts as subscribed even without CONTROLLER_MQTT_SUBSCRIBE.
    controllerService.setPresenceSupported(true);
    list = await call('/api/controllers', owner);
    assert.equal(list.json.controllerMqttSubscribe, true);
    controllerService.setPresenceSupported(false);
  });

  test('still requires a session (no flags for anonymous callers)', async () => {
    const r = await call('/api/controllers');
    assert.equal(r.status, 401);
    assert.equal(r.json?.controllerMqttSubscribe, undefined);
  });
});

// ─── P3: Socket.IO CORS = Express CORS ────────────────────────────────────────

describe('P3 — Socket.IO CORS uses the Express allowlist', () => {
  const ENVS: NodeJS.ProcessEnv[] = [
    {},
    { FRONTEND_URL: 'https://iot.spaceautotech.com', CORS_ORIGIN: 'https://space-iot-git-feature-x.vercel.app, https://ops.example.com' },
  ];
  const ORIGINS = [
    'https://iot.spaceautotech.com', 'https://www.iot.spaceautotech.com', 'https://space-iot-git-feature-x.vercel.app',
    'https://ops.example.com', 'http://localhost:4000', 'http://192.168.1.20:4000', 'https://evil.example.com',
    'https://evil-site.vercel.app', 'https://iot.spaceautotech.com.attacker.io', undefined,
  ];
  const decide = (check: (o: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => void, origin: string | undefined) =>
    new Promise<boolean>((resolve) => check(origin, (err, allow) => resolve(!err && allow === true)));

  const quiet = async (fn: () => Promise<void>) => {
    const warn = console.warn;
    console.warn = () => undefined;   // "CORS blocked origin" lines are expected here
    try { await fn(); } finally { console.warn = warn; }
  };

  test('same decision as createCorsOriginCheck for every env × mode × origin', async () => {
    await quiet(async () => {
      for (const env of ENVS) {
        for (const prod of [true, false]) {
          const opts = socketCorsOptions(env, prod);
          assert.equal(opts.credentials, true);
          assert.deepEqual(opts.methods, ['GET', 'POST']);
          for (const origin of ORIGINS) {
            assert.equal(
              await decide(opts.origin, origin),
              await decide(createCorsOriginCheck(env, prod), origin),
              `env=${JSON.stringify(env)} prod=${prod} origin=${origin}`,
            );
          }
        }
      }
      // Spot checks of the shared policy.
      const prodOpts = socketCorsOptions(ENVS[1], true);
      assert.equal(await decide(prodOpts.origin, 'https://www.iot.spaceautotech.com'), true, 'www works for sockets too');
      assert.equal(await decide(prodOpts.origin, 'https://space-iot-git-feature-x.vercel.app'), true, 'configured preview');
      assert.equal(await decide(prodOpts.origin, 'https://evil-site.vercel.app'), false);
      assert.equal(await decide(prodOpts.origin, 'http://localhost:4000'), false, 'no localhost in production');
    });
  });

  test('a real Socket.IO polling handshake honours the allowlist', async () => {
    const env = ENVS[1];
    const srv = http.createServer();
    const io = new Server(srv, { cors: socketCorsOptions(env, true) });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as any).port;
    const handshake = (origin: string) => new Promise<{ status: number; acao?: string; acac?: string }>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/socket.io/?EIO=4&transport=polling', headers: { Origin: origin } }, (res) => {
        res.resume();
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          acao: res.headers['access-control-allow-origin'] as string | undefined,
          acac: res.headers['access-control-allow-credentials'] as string | undefined,
        }));
      });
      req.on('error', reject);
    });
    try {
      await quiet(async () => {
        for (const origin of ['https://iot.spaceautotech.com', 'https://www.iot.spaceautotech.com', 'https://space-iot-git-feature-x.vercel.app']) {
          const r = await handshake(origin);
          assert.equal(r.status, 200, origin);
          assert.equal(r.acao, origin, `ACAO echoes ${origin}`);
          assert.equal(r.acac, 'true');
        }
        for (const origin of ['https://evil.example.com', 'https://evil-site.vercel.app', 'http://localhost:4000']) {
          const r = await handshake(origin);
          assert.equal(r.status, 400, `${origin} refused server-side`);
          assert.equal(r.acao, undefined, `${origin}: no ACAO header`);
        }
      });
    } finally {
      io.close();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

// ─── P2-4: one payload shape per event ────────────────────────────────────────

describe('P2-4 — realtime event payloads', () => {
  const at = new Date('2026-01-02T03:04:05.000Z');

  test('deviceData: the flat SCADA fields AND the nested data object, in one event', () => {
    const e = deviceDataEvent('dev1', { pressure: 2.5, relays: [true, false], inputs: [false], setpoint: 3, rssi: -60, temperature: 21, humidity: 40, value: 1 }, at);
    assert.equal(e.deviceId, 'dev1');
    assert.equal(e.pressure, 2.5);
    assert.deepEqual(e.relays, [true, false]);
    assert.equal(e.setpoint, 3);
    assert.equal(e.timestamp, at);
    assert.deepEqual(e.data, { temperature: 21, humidity: 40, value: 1, timestamp: at });
  });

  test('deviceTelemetry: numbers only, missing readings null, ESP32 pressure → pt1', () => {
    const e = deviceTelemetryEvent('dev1', { pressure: 4.2, rssi: -71, battery: 'x', tamper: 'yes' }, at);
    assert.deepEqual(e, { deviceId: 'dev1', receivedAt: at.toISOString(), pt1: 4.2, pt2: null, battery: null, solar: null, tamper: false, rssi: -71, snr: null });
    const m = deviceTelemetryEvent('dev1', { pt1: 1, pt2: 2, pressure: 9, tamper: true, snr: 7.5, solar: Number.NaN }, at, 'MANIFOLD-01');
    assert.equal(m.manifoldId, 'MANIFOLD-01');
    assert.equal(m.pt1, 1, 'pt1 wins over pressure');
    assert.equal(m.pt2, 2);
    assert.equal(m.tamper, true);
    assert.equal(m.snr, 7.5);
    assert.equal(m.solar, null, 'NaN is not a reading');
  });

  test('manifoldOnline carries the flag and the stored status; controlAck names the device', () => {
    assert.deepEqual(manifoldOnlineEvent('M-1', true, at), { manifoldId: 'M-1', isOnline: true, status: 'Active', timestamp: at });
    assert.deepEqual(manifoldOnlineEvent('M-1', false, at), { manifoldId: 'M-1', isOnline: false, status: 'Offline', timestamp: at });
    assert.deepEqual(controlAckEvent('dev1', { relay: 2, state: true }, at), { deviceId: 'dev1', payload: { relay: 2, state: true }, timestamp: at });
    assert.deepEqual(
      controlAckEvent('dev1', { setpoint: 3 }, at, { commandId: 'c1', status: 'ACKNOWLEDGED' }),
      { deviceId: 'dev1', payload: { setpoint: 3 }, timestamp: at, commandId: 'c1', status: 'ACKNOWLEDGED' },
    );
  });

  test('emit sites use the shared payloads and the shared CORS check', () => {
    const src = (rel: string) => readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const server = src('server.ts');
    assert.equal(server.match(/\.emit\('deviceData'/g)?.length, 1, 'one deviceData event per device message');
    assert.match(server, /\.emit\('deviceData', deviceDataEvent\(/);
    assert.match(server, /\.emit\('deviceTelemetry', deviceTelemetryEvent\(/);
    assert.match(server, /\.to\(`manifold-\$\{code\}`\)/, 'telemetry also reaches the manifold-{code} room');
    assert.match(server, /\.emit\('manifoldOnline', manifoldOnlineEvent\(/);
    assert.match(server, /cors: socketCorsOptions\(process\.env, isProduction\)/);
    assert.match(server, /origin: createCorsOriginCheck\(process\.env, isProduction\)/);
    assert.match(server, /app\.get\('\/api\/health', healthHandler\(/);
    // H-02: controlAck comes from the device ACK / expiry (services/deviceCommands.ts), never from the send.
    assert.doesNotMatch(src('controllers/deviceController.ts'), /'controlAck'/);
    assert.match(src('services/deviceCommands.ts'), /'controlAck', controlAckEvent\(/);
  });
});

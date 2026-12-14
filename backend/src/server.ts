import express from 'express';
import { createServer } from 'http';
import * as net from 'net';
import { Server } from 'socket.io';
import mongoose from 'mongoose';
import cors from 'cors';
import dotenv from 'dotenv';
import mqtt from 'mqtt';
import Aedes from 'aedes';

// Import routes and models
import authRoutes from './routes/authRoutes';
import adminRoutes from './routes/adminRoutes';
import deviceRoutes, { deviceRegistrationRouter } from './routes/deviceRoutes';
import wifiRoutes from './routes/wifiRoutes';
import manifoldRoutes from './routes/manifoldRoutes';
import valveRoutes from './routes/valveRoutes';
import componentRoutes from './routes/componentRoutes';
import ttnRoutes from './routes/ttnRoutes';
import ttnWebhookRoutes from './routes/ttnWebhookRoutes';
import networkDeviceRoutes from './routes/networkDeviceRoutes';
import ticketRoutes from './routes/ticketRoutes';
import roleRoutes from './routes/roleRoutes';
import teamRoutes from './routes/teamRoutes';
import activityLogRoutes from './routes/activityLogRoutes';
import consoleDashboardRoutes from './routes/consoleDashboardRoutes';
import { Device } from './models/Device';
import { DeviceData, deviceDataRetentionDays, syncDeviceDataRetention } from './models/DeviceData';
import { NetworkDevice } from './models/NetworkDevice';
import { Manifold } from './models/Manifold';
import { Valve } from './models/Valve';
import { ensureSystemConfig } from './models/SystemConfig';

// Import utilities and services
import { validateEnv, getEnvConfig } from './utils/validateEnv';
import { awsIotService, AwsIotConfig } from './services/awsIotService';
import { ttnMqttService } from './services/ttnMqttService';
import { connectGsmMqtt, disconnectGsmMqtt, setGsmMessageHandler } from './services/gsmMqttService';
import { TTNApplication } from './models/TTNApplication';
import { syncAllTTNApplications } from './services/ttnSync';
import { AUTO_OFF_SWEEP_INTERVAL_MS, expireValveCommands, handleManifoldAck, runValveAutoOffSweep, validStatusEntries } from './services/valveCommands';
import { DEVICE_OFFLINE_SWEEP_INTERVAL_MS, markSilentDevicesOffline } from './services/deviceOfflineSweep';
import { auth } from './middleware/auth';
import { authorize } from './middleware/authorize';
import { seedDefaultRoles } from './controllers/roleController';
import { escapeRegex } from './utils/queryParams';
import { deviceDataEvent, deviceTelemetryEvent, manifoldOnlineEvent } from './utils/realtimeEvents';
import { forceHttps, secureCookieFlags, securityHeaders } from './middleware/securityHeaders';
import { socketAuth } from './middleware/socketAuth';
import crypto from 'crypto';
import controllerRoutes from './routes/controllerRoutes';
import groundCalibrationRoutes from './routes/groundCalibrationRoutes';
import groundMonitoringRoutes from './routes/groundMonitoringRoutes';
import { groundMonitoringService, persistGroundTelemetry } from './services/groundMonitoringMqttService';
import { registerGroundMonitoringSocketHandlers } from './sockets/groundMonitoringSocket';
import { logActivity } from './utils/logActivity';
import hierarchyRoutes from './routes/hierarchyRoutes';
import reportRoutes from './routes/reportRoutes';
import bootstrapRoutes from './routes/bootstrapRoutes';
import boardProfileRoutes from './routes/boardProfileRoutes';
import provisioningTokenRoutes from './routes/provisioningTokenRoutes';
import { ensureDefaultBoardProfile } from './controllers/boardProfileController';
import { controllerService, commandsEnabled, verifyControllerLogin } from './services/controllerService';
import { controllerAlarmEngine } from './services/controllerAlarmEngine';
import { isSmtpConfigured, sendAlarmEmail } from './services/emailService';
import { createControllerAcl, applyControllerAcl } from './services/mqttAcl';
import { internalBrokerHost, mqttAnonymousPolicy, mqttBindHost, verifyDeviceLogin } from './services/mqttBrokerPolicy';
import { createCorsOriginCheck, socketCorsOptions } from './utils/corsPolicy';
import { healthHandler } from './routes/health';
import { attachControllerPresence } from './services/controllerPresence';
import { readMqttTlsConfig, startMqttTlsListener } from './services/mqttTlsListener';
import { registerControllerSocketHandlers } from './sockets/controllerSocket';
import { registerProvisioningSocketHandlers } from './sockets/provisioningSocket';
import { provisioningInbox } from './services/provisioningInbox';
import { registerResourceSocketHandlers } from './sockets/resourceSocket';
import { subscribeControllerState, mqttJsSubscriber, controllerSubscriptionEnabled } from './services/controllerSubscription';

// Credentials for the backend's own publisher on the LOCAL Aedes broker. Generated per
// process and held only in memory; required so no other client can impersonate it.
const INTERNAL_MQTT_CLIENT_ID = 'backend-publisher';
const INTERNAL_MQTT_USERNAME = 'spaceiot-backend-internal';
const INTERNAL_MQTT_PASSWORD = crypto.randomBytes(32).toString('base64url');

// Load environment variables
dotenv.config();

// Validate environment variables before proceeding
validateEnv();

const config = getEnvConfig();
const isProduction = config.isProduction;

console.log(`Starting server in ${config.nodeEnv} mode...`);

const app = express();
const httpServer = createServer(app);
// Same origin check as the Express API (utils/corsPolicy.ts): www / configured preview origins work
// for the long-polling transport, and an unlisted origin is refused server-side, which also covers
// the WebSocket upgrade (browsers apply no CORS to WebSockets).
const io = new Server(httpServer, {
  cors: socketCorsOptions(process.env, isProduction),
});

// Middleware - CORS configuration
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(forceHttps(isProduction && process.env.FORCE_HTTPS !== 'false'));
app.use(securityHeaders(isProduction));
app.use(secureCookieFlags(isProduction));

const corsOptions = {
  // Explicit allowlist only (utils/corsPolicy.ts): FRONTEND_URL + CORS_ORIGIN; no wildcards.
  origin: createCorsOriginCheck(process.env, isProduction),
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
  // Report downloads (Phase 2C) read the file name and row count across origins (dev / previews).
  exposedHeaders: ['Content-Disposition', 'X-Report-Rows'],
};

// ── ESP32 device registration BEFORE CORS ────────────────────────────────────
// ESP32/IoT devices never send an Origin header so they are blocked by CORS.
// This endpoint must be accessible from any HTTP client (no browser requirement).
// The only route that serves registration (audit P1-5); rate-limited (routes/deviceRoutes.ts).
app.use('/api/devices/register', deviceRegistrationRouter);
// TTN webhooks BEFORE CORS and before the authenticated /api/ttn router (audit P1-4): The Things
// Network sends no Origin header and no JWT. Every request must carry the application's webhook
// secret (routes/ttnWebhookRoutes.ts), compared in constant time.
app.use('/api/ttn/webhook', express.json(), ttnWebhookRoutes);
// 4G controller zero-touch bootstrap (fleet commissioning) — also device-facing, no Origin header.
app.use('/api/controllers/bootstrap', bootstrapRoutes);
// Bulk CSV import sends up to 1000 rows; give only this route a larger JSON limit (default 100 kb).
app.use('/api/controllers/bulk-import', express.json({ limit: '1mb' }));

// Health check endpoint BEFORE CORS (for Railway/load balancers without Origin header)
// Also reports the 4G controller switches (read-only booleans, routes/health.ts).
app.get('/api/health', healthHandler({
  environment: config.nodeEnv,
  databaseConnected: () => mongoose.connection.readyState === 1,
  mqttConnected: () => {
    if (config.mqttMode === 'aws') return awsIotService.isConnected();
    if (config.mqttMode === 'cloud') return cloudMqttClient?.connected ?? false;
    return Boolean(app.get('mqttClient')?.connected);
  },
}));

app.use(cors(corsOptions));
app.use(express.json());

// Socket.IO room emit, shared by the services below (they take an emitter instead of `io`).
const emitToRoom = (room: string, event: string, data: unknown) => { io.to(room).emit(event, data); };

// Every background timer, so graceful shutdown can stop them all (OPS-06).
const intervals: NodeJS.Timeout[] = [];
const timeouts: NodeJS.Timeout[] = [];

// MQTT message handler function - works with both Aedes and AWS IoT
const handleMqttMessage = async (topic: string, message: Buffer) => {
  // 4G controllers are handled entirely by their own adapter (and never touch the
  // Device heartbeat map below).
  if (topic.startsWith('controllers/')) {
    try {
      await controllerService.handleMessage(topic, message);
    } catch (err) {
      console.error('Controller MQTT handler error:', err);
    }
    return;
  }

  const topicParts = topic.split('/');
  const [prefix, deviceId, type] = topicParts;
  console.log(`MQTT message received on topic: ${topic}`);
  console.log(`Topic parsed: prefix=${prefix}, deviceId=${deviceId}, type=${type}`);

  try {
    // Device liveness is `lastSeen` in MongoDB (written below); the offline sweep reads it (OPS-05).
    if (prefix === 'devices') {
      if (type === 'online') {
        const isOnline = message.toString() === 'true';
        console.log(`Processing online status for device ${deviceId}: ${isOnline}`);

        let updatedDevice = await Device.findOneAndUpdate(
          { mqttTopic: `devices/${deviceId}` },
          { status: isOnline ? 'online' : 'offline', lastSeen: new Date() },
          { new: true }
        );

        if (!updatedDevice) {
          updatedDevice = await Device.findOneAndUpdate(
            { mqttTopic: { $regex: `/${escapeRegex(deviceId)}$`, $options: 'i' } },
            { status: isOnline ? 'online' : 'offline', lastSeen: new Date() },
            { new: true }
          );
        }

        // Fallback: SCADA device using _id as topic segment
        if (!updatedDevice && mongoose.isValidObjectId(deviceId)) {
          updatedDevice = await Device.findByIdAndUpdate(
            deviceId,
            { status: isOnline ? 'online' : 'offline', lastSeen: new Date() },
            { new: true }
          );
        }

        if (updatedDevice) {
          console.log(`Updated device status: ${updatedDevice._id} -> ${updatedDevice.status}`);
          // Owner-only (ownership-checked device room); previously broadcast to every socket.
          io.to(`device_${updatedDevice._id}`).emit('deviceStatus', { deviceId: updatedDevice._id, status: updatedDevice.status });
        } else {
          const allDevices = await Device.find({}, 'mqttTopic');
          console.log(`No device found for: ${deviceId}. Available: ${allDevices.map(d => d.mqttTopic).join(', ')}`);
        }
      } else if (type === 'data') {
        try {
          const data = JSON.parse(message.toString());
          let temperature = 0, humidity = 0, value = 0;

          if (data.data) {
            temperature = data.data.temperature ?? 0;
            humidity = data.data.humidity ?? 0;
            value = data.data.value ?? 0;
          } else {
            temperature = data.temperature ?? 0;
            humidity = data.humidity ?? 0;
            value = data.value ?? 0;
          }

          console.log(`Processing data for ${deviceId}: temp=${temperature}, humidity=${humidity}`);

          let updatedDevice = await Device.findOneAndUpdate(
            { mqttTopic: `devices/${deviceId}` },
            {
              $set: {
                status: 'online',
                lastSeen: new Date(),
                lastData: { timestamp: new Date(), value: temperature },
                settings: { temperature, humidity, value }
              }
            },
            { new: true }
          );

          if (!updatedDevice) {
            updatedDevice = await Device.findOneAndUpdate(
              { mqttTopic: { $regex: `/${escapeRegex(deviceId)}$`, $options: 'i' } },
              {
                $set: {
                  status: 'online',
                  lastSeen: new Date(),
                  lastData: { timestamp: new Date(), value: temperature },
                  settings: { temperature, humidity, value }
                }
              },
              { new: true }
            );
          }

          // Also try lookup by _id for SCADA devices (firmware uses deviceId as topic segment)
          if (!updatedDevice && mongoose.isValidObjectId(deviceId)) {
            updatedDevice = await Device.findByIdAndUpdate(
              deviceId,
              {
                $set: {
                  status: 'online',
                  lastSeen: new Date(),
                  lastData: { timestamp: new Date(), value: temperature },
                  settings: { temperature, humidity, value }
                }
              },
              { new: true }
            );
          }

          if (updatedDevice) {
            console.log(`Updated device data: ${updatedDevice._id}`);

            // Save time-series record for SCADA devices
            const pressure  = data.pressure  ?? temperature;
            const relays    = Array.isArray(data.relays)  ? data.relays  : Array(8).fill(false);
            const inputs    = Array.isArray(data.inputs)  ? data.inputs  : Array(7).fill(false);
            const setpoint  = data.setpoint  ?? 0;
            const rssi      = data.rssi      ?? 0;

            DeviceData.create({
              deviceId:  updatedDevice._id,
              timestamp: new Date(),
              pressure,
              relays,
              inputs,
              setpoint,
              rssi,
            }).catch((e: unknown) => console.error('DeviceData save error:', e));

            // One deviceData event per message to the owner-only device room: the flat SCADA fields
            // and `data` (utils/realtimeEvents.ts). It used to be two events in two shapes, which
            // crashed listeners expecting the other one.
            const receivedAt = new Date();
            const devId = String(updatedDevice._id);
            io.to(`device_${devId}`).emit('deviceData', deviceDataEvent(devId, {
              pressure, relays, inputs, setpoint, rssi, temperature, humidity, value,
            }, receivedAt));

            // Sensor readings for the SCADA, manifold and console screens: the device room and, when
            // the device drives a manifold, that manifold's room (named after its code).
            try {
              const linked = await Manifold.findOne({ esp32DeviceId: updatedDevice._id }).select('manifoldId');
              const code = linked?.manifoldId ? String(linked.manifoldId) : undefined;
              const target = code ? io.to(`device_${devId}`).to(`manifold-${code}`) : io.to(`device_${devId}`);
              target.emit('deviceTelemetry', deviceTelemetryEvent(devId, data, receivedAt, code));
            } catch (telemetryErr) {
              console.error('deviceTelemetry emit error:', telemetryErr);
            }

            // Also update linked NetworkDevice (Wi-Fi) and emit to room
            try {
              const netDev = await NetworkDevice.findOneAndUpdate(
                { protocol: 'wifi', mqttDeviceId: deviceId },
                { status: 'online', lastSeen: new Date() },
                { new: true }
              );
              if (netDev) {
                io.to(`netdev-${netDev._id}`).emit('networkDeviceData', {
                  deviceId: netDev._id,
                  data: {
                    temperature,
                    humidity,
                    rssi: data.rssi,
                    ledState: data.ledState,
                    pinsActive: data.pinsActive,
                    timestamp: new Date()
                  }
                });
              }
            } catch (netErr) {
              console.error('Error updating linked NetworkDevice:', netErr);
            }
          }
        } catch (err) {
          console.error('Error parsing device data:', err);
        }
      }
    } else if (prefix === 'gsm') {
      try {
        const netDev = await NetworkDevice.findOneAndUpdate(
          { protocol: 'gsm', mqttDeviceId: deviceId },
          { status: type === 'online' ? (message.toString() === 'true' ? 'online' : 'offline') : 'online', lastSeen: new Date() },
          { new: true }
        );
        if (!netDev) {
          console.log(`No GSM NetworkDevice found for mqttDeviceId: ${deviceId}`);
        } else if (type === 'data') {
          const d = JSON.parse(message.toString());
          if (d.signal !== undefined) {
            netDev.signalStrength = d.signal;
            await netDev.save();
          }
          io.to(`netdev-${netDev._id}`).emit('networkDeviceData', { deviceId: netDev._id, data: d });
        } else if (type === 'location') {
          const loc = JSON.parse(message.toString());
          await NetworkDevice.findByIdAndUpdate(netDev._id, { 'gsm.location': loc });
          io.to(`netdev-${netDev._id}`).emit('networkDeviceLocation', { deviceId: netDev._id, location: loc });
        } else if (type === 'online') {
          io.to(`netdev-${netDev._id}`).emit('networkDeviceStatus', { deviceId: netDev._id, status: netDev.status });
        }
      } catch (gsmErr) {
        console.error('Error processing GSM MQTT message:', gsmErr);
      }
    } else if (prefix === 'manifolds') {
      const manifoldId = deviceId;
      console.log(`Processing manifold ${type} for ${manifoldId}`);

      if (type === 'status') {
        let statusData: any;
        try { statusData = JSON.parse(message.toString()); } catch { console.warn(`Invalid JSON in manifold status from ${manifoldId}`); return; }
        // Only well-formed entries (valveNumber + ON/OFF/FAULT) reach the valves (services/valveCommands.ts).
        const reported = validStatusEntries(statusData?.valves);
        const manifold = await Manifold.findOne({ manifoldId });
        if (manifold) {
          for (const valveData of reported) {
            const reportedAt = new Date();
            const updatedValve = await Valve.findOneAndUpdate(
              { manifoldId: manifold._id, valveNumber: valveData.valveNumber },
              {
                // Device-reported state (SCADA-02): currentStatus mirrors reportedStatus.
                'operationalData.currentStatus': valveData.status,
                'operationalData.reportedStatus': valveData.status,
                'operationalData.reportedAt': reportedAt,
                ...(valveData.mode ? { 'operationalData.mode': valveData.mode } : {}),
                updatedAt: reportedAt
              },
              { new: true }
            );
            if (
              updatedValve?.alarmConfig?.enabled &&
              updatedValve.alarmConfig.ruleType === 'STATUS' &&
              updatedValve.alarmConfig.metric === 'status' &&
              valveData.status === updatedValve.alarmConfig.triggerStatus
            ) {
              const existingActive = updatedValve.alarms.find(
                (alarm) => !alarm.acknowledged && alarm.message === `Valve ${updatedValve.valveNumber} status ${valveData.status}`
              );
              if (!existingActive) {
                updatedValve.alarms.push({
                  alarmId: `AL-${Date.now()}-${updatedValve.valveNumber}`,
                  severity: valveData.status === 'FAULT' ? 'CRITICAL' : 'WARNING',
                  message: `Valve ${updatedValve.valveNumber} status ${valveData.status}`,
                  timestamp: new Date(),
                  acknowledged: false
                } as any);
                await updatedValve.save();
              }
            }
          }
          await Manifold.findByIdAndUpdate(manifold._id, { updatedAt: new Date() });
        }
        io.to(`manifold-${manifoldId}`).emit('manifoldStatus', {
          manifoldId,
          valves: reported,
          timestamp: statusData?.timestamp || Date.now()
        });
      } else if (type === 'online') {
        const isOnline = message.toString() === 'true';
        const manifold = await Manifold.findOneAndUpdate(
          { manifoldId },
          { status: isOnline ? 'Active' : 'Offline', updatedAt: new Date() },
          { new: true }
        );
        if (manifold) {
          io.to(`manifold-${manifoldId}`).emit('manifoldOnline', manifoldOnlineEvent(manifoldId, isOnline));
        }
      } else if (type === 'ack') {
        // { commandId, manifoldId } lookup (MQTT-02); success:false → FAILED (SCADA-03); a successful
        // ACK records the device-reported valve state and emits commandAcknowledged + manifoldStatus.
        const outcome = await handleManifoldAck(manifoldId, message, { emit: emitToRoom });
        if (outcome.result !== 'acknowledged' && outcome.result !== 'failed') {
          console.warn(`[Manifold ACK] ${manifoldId}: ${outcome.result}`);
        }
      }
    }
  } catch (error) {
    console.error('Error processing MQTT message:', error);
  }
};

// ============================================================
// ===== MQTT SETUP (3 modes: local, aws, cloud) =====
// ============================================================

let aedes: Aedes | null = null;
let mqttServer: net.Server | null = null;
let mqttTlsServer: import('tls').Server | null = null;
let mqttClient: mqtt.MqttClient | null = null;
let cloudMqttClient: mqtt.MqttClient | null = null;

async function setupMqtt() {
  const mqttMode = config.mqttMode;
  console.log(`Setting up MQTT in '${mqttMode}' mode...`);

  if (mqttMode === 'aws') {
    // AWS IoT Core
    const awsConfig: AwsIotConfig = {
      endpoint: config.awsIotEndpoint!,
      certPath: config.awsIotCertPath!,
      keyPath: config.awsIotKeyPath!,
      caPath: config.awsIotCaPath!,
      clientId: `iotspace-backend-${Date.now()}`,
      region: config.awsRegion!
    };

    await awsIotService.initialize(awsConfig, handleMqttMessage);

    await awsIotService.subscribe('devices/+/data');
    await awsIotService.subscribe('devices/+/online');
    await awsIotService.subscribe('manifolds/+/status');
    await awsIotService.subscribe('manifolds/+/online');
    await awsIotService.subscribe('manifolds/+/ack');
    await awsIotService.subscribe('gsm/+/data');
    await awsIotService.subscribe('gsm/+/online');
    await awsIotService.subscribe('gsm/+/location');
    // 4G controllers: opt-in (CONTROLLER_MQTT_SUBSCRIBE === 'true'); never blocks startup.
    await subscribeControllerState((filter) => awsIotService.subscribe(filter), 'aws');

    app.set('mqttClient', {
      publish: (topic: string, message: string, options?: any, callback?: (err?: Error) => void) => {
        awsIotService.publish(topic, message, options?.qos || 1)
          .then(() => callback?.())
          .catch((err) => callback?.(err));
      },
      connected: () => awsIotService.isConnected()
    });

    console.log('AWS IoT Core setup complete');

  } else if (mqttMode === 'cloud') {
    // Cloud MQTT broker (HiveMQ, EMQX, etc.)
    const brokerUrl = config.mqttBrokerUrl!;
    console.log(`Connecting to cloud MQTT broker: ${brokerUrl}`);

    cloudMqttClient = mqtt.connect(brokerUrl, {
      username: config.mqttUsername,
      password: config.mqttPassword,
      clientId: `iotspace-backend-${Date.now()}`,
      reconnectPeriod: 5000,
      connectTimeout: 10000,
    });

    cloudMqttClient.on('connect', () => {
      console.log('Connected to cloud MQTT broker');

      // Subscribe to device topics
      const topics = [
        'devices/+/data',
        'devices/+/online',
        'manifolds/+/status',
        'manifolds/+/online',
        'manifolds/+/ack',
        'gsm/+/data',
        'gsm/+/online',
        'gsm/+/location'
      ];
      cloudMqttClient!.subscribe(topics, { qos: 1 }, (err) => {
        if (err) {
          console.error('Cloud MQTT subscribe error:', err);
        } else {
          console.log('Subscribed to device topics on cloud broker');
        }
      });
      // 4G controllers: separate, opt-in subscription (CONTROLLER_MQTT_SUBSCRIBE === 'true').
      void subscribeControllerState(mqttJsSubscriber(cloudMqttClient!), 'cloud');
    });

    cloudMqttClient.on('message', async (topic, message) => {
      if (topic.startsWith('devices/') || topic.startsWith('manifolds/') || topic.startsWith('gsm/') || topic.startsWith('controllers/')) {
        try {
          await handleMqttMessage(topic, message);
        } catch (err) {
          console.error('Cloud MQTT message handler error:', err);
        }
      }
    });

    cloudMqttClient.on('error', (err) => {
      console.error('Cloud MQTT error:', err);
    });

    cloudMqttClient.on('offline', () => {
      console.warn('Cloud MQTT client offline, will reconnect...');
    });

    // Store cloud client in app context for controllers
    app.set('mqttClient', cloudMqttClient);

    console.log('Cloud MQTT setup complete');

  } else {
    // Local Aedes broker (default for development)
    aedes = new Aedes();
    // Authentication + ACL (services/mqttAcl.ts): the backend, 4G controllers and ESP32 devices
    // (deviceId + apiKey) authenticate; anonymous clients are refused unless
    // MQTT_ALLOW_ANONYMOUS_TELEMETRY=true (telemetry publish only, never commands).
    const anonymousPolicy = mqttAnonymousPolicy(process.env);
    const bindHost = mqttBindHost(process.env);
    // Optional public TLS listener (controllers only). Off unless MQTT_TLS_* are all set.
    const tlsConfig = readMqttTlsConfig(process.env);
    const tlsSockets = new WeakSet<object>();
    const controllerAcl = createControllerAcl({
      requireAuthenticated: (client) => !!client?.conn && tlsSockets.has(client.conn),
      internalClientId: INTERNAL_MQTT_CLIENT_ID,
      internalUsername: INTERNAL_MQTT_USERNAME,
      internalPassword: INTERNAL_MQTT_PASSWORD,
      // Reason category only (owner diagnostics); the MQTT client always gets the same refusal.
      verifyController: verifyControllerLogin,
      verifyDevice: verifyDeviceLogin,
      anonymous: anonymousPolicy,
      onControllerAuthenticated: (client, controllerId, deviceId) => controllerService.presenceAuthenticated(client, controllerId, deviceId),
      onControllerAuthFailure: (failure) => controllerService.presenceAuthFailure(failure),
    });
    applyControllerAcl(aedes, controllerAcl);
    // D3.3: MQTT connection presence for authenticated controllers (this in-process broker only).
    attachControllerPresence(aedes, controllerAcl.identityOf, controllerService);
    controllerService.setPresenceSupported(true);
    mqttServer = net.createServer(aedes.handle);

    // Handle EADDRINUSE: if port is already in use, connect as client to existing broker
    mqttServer.on('error', (err: any) => {
      if (err.code === 'EADDRINUSE') {
        console.warn(`[MQTT] Port ${config.mqttPort} already in use — connecting as client to existing broker`);
        // A foreign broker's sessions are invisible to this process: presence is unavailable.
        controllerService.setPresenceSupported(false);
        const topics = [
          'devices/+/data', 'devices/+/online',
          'manifolds/+/status', 'manifolds/+/online', 'manifolds/+/ack',
          'gsm/+/data', 'gsm/+/online', 'gsm/+/location'
        ];
        setTimeout(() => {
          const fallback = mqtt.connect(`mqtt://localhost:${config.mqttPort}`, {
            reconnectPeriod: 2000,
            connectTimeout: 5000,
            clientId: `backend-fallback-${Date.now()}`
          });
          fallback.on('connect', () => {
            console.log('[MQTT] Connected to existing broker');
            fallback.subscribe(topics, { qos: 0 });
            // Foreign broker: controller subscription is opt-in, and the broker's ACL will
            // usually refuse it — 4G controllers are not supported in this fallback mode.
            void subscribeControllerState(mqttJsSubscriber(fallback), 'local-fallback');
          });
          fallback.on('message', async (topic: string, message: Buffer) => {
            try { await handleMqttMessage(topic, message); } catch {}
          });
          fallback.on('error', (e) => console.warn('[MQTT] Fallback client error:', e.message));
          mqttClient = fallback;
          app.set('mqttClient', fallback);
        }, 500);
      } else {
        console.error('[MQTT] Server error:', err);
      }
    });

    // Plaintext listener: 127.0.0.1 unless MQTT_BIND_HOST says otherwise (never 0.0.0.0 by accident).
    mqttServer.listen(config.mqttPort, bindHost, () => {
      console.log(`MQTT Broker running on ${bindHost}:${config.mqttPort} (plaintext)`);
      if (bindHost === '0.0.0.0' || bindHost === '::') {
        console.warn('[MQTT] Plaintext listener is reachable from the network (MQTT_BIND_HOST). Use only on a trusted LAN or behind a firewall.');
      }
      console.log(`  - Anonymous clients: ${anonymousPolicy === 'deny' ? 'refused' : 'TELEMETRY ONLY (MQTT_ALLOW_ANONYMOUS_TELEMETRY=true)'}`);
    });

    if (tlsConfig.enabled) {
      mqttTlsServer = startMqttTlsListener(aedes.handle as any, tlsConfig, tlsSockets);
    } else if ('error' in tlsConfig) {
      console.error(`[MQTT TLS] ${tlsConfig.error}. TLS listener NOT started.`);
    }

    aedes.on('client', (client) => {
      console.log(`MQTT Client Connected: ${client?.id || 'unknown'}`);
    });

    aedes.on('clientDisconnect', (client) => {
      console.log(`MQTT Client Disconnected: ${client?.id || 'unknown'}`);
    });

    aedes.on('subscribe', (subscriptions, client) => {
      console.log(`MQTT Client ${client?.id} subscribed to: ${subscriptions.map(s => s.topic).join(', ')}`);
    });

    aedes.on('publish', async (packet, client) => {
      const topic = packet.topic;
      if (topic.startsWith('$')) return;

      if (client) {
        console.log(`MQTT Publish from ${client.id}: ${topic}`);
      }

      if (topic.startsWith('devices/') || topic.startsWith('manifolds/') || topic.startsWith('gsm/') || topic.startsWith('controllers/')) {
        try {
          await handleMqttMessage(topic, packet.payload as Buffer);
        } catch (err) {
          console.error('Aedes message handler error:', err);
        }
      }
    });

    // Create MQTT client for PUBLISHING only
    setTimeout(() => {
      // Connect to the address actually bound ('localhost' may resolve to ::1 and miss 127.0.0.1).
      mqttClient = mqtt.connect(`mqtt://${internalBrokerHost(bindHost)}:${config.mqttPort}`, {
        reconnectPeriod: 1000,
        connectTimeout: 5000,
        clientId: INTERNAL_MQTT_CLIENT_ID,
        username: INTERNAL_MQTT_USERNAME,
        password: INTERNAL_MQTT_PASSWORD,
      });

      mqttClient.on('connect', () => {
        console.log('Backend MQTT publisher ready');
      });

      app.set('mqttClient', mqttClient);
    }, 500);
  }
}

// Background sweeps (device offline, valve command expiry, valve auto-off, TTN sync) start in
// startServer() once MongoDB is connected, and are stopped by shutdown().

// Socket.io authentication middleware — accepts access tokens only
io.use(socketAuth);

// Socket.io connection
io.on('connection', (socket) => {
  console.log('A user connected');

  // 4G controller rooms — ownership-checked joins only.
  registerControllerSocketHandlers(socket);
  // Plug & Approve inbox — engineering roles only; content-free "changed" signals.
  registerProvisioningSocketHandlers(socket);

  // Device / network-device / manifold / TTN rooms and manifold status — ownership-checked
  // (sockets/resourceSocket.ts). Room names and payloads are unchanged.
  registerResourceSocketHandlers(socket);
  // Ground Monitoring site rooms (private HiveMQ broker) — page + module checked joins.
  registerGroundMonitoringSocketHandlers(socket);

  // requestDeviceStatus is handled (ownership-checked) in sockets/resourceSocket.ts.

  socket.on('disconnect', () => {
    console.log('User disconnected');
  });
});

// MongoDB connection is awaited in startServer() below

// ============================================================
// ===== HEALTH CHECK ENDPOINT =====
// ============================================================

// ============================================================
// ===== DEBUG ENDPOINTS (Development Only) =====
// ============================================================

if (!isProduction) {
  // Development only, and admin-only even there (SEC-15): a mis-set NODE_ENV must not expose the
  // device inventory to anonymous callers.
  app.use('/api/debug', auth, authorize('admin'));
  // Debug endpoint to list all devices with their MQTT topics
  app.get('/api/debug/devices', async (req, res) => {
    try {
      const devices = await Device.find({}, 'name mqttTopic status lastSeen');
      res.json({
        count: devices.length,
        devices: devices.map(d => ({
          id: d._id, name: d.name, mqttTopic: d.mqttTopic, status: d.status, lastSeen: d.lastSeen
        }))
      });
    } catch (error) {
      console.error('[debug] devices:', error);
      res.status(500).json({ error: 'Debug query failed' });
    }
  });

  // Debug endpoint to check database status
  app.get('/api/debug/db-status', async (req, res) => {
    try {
      const dbName = mongoose.connection.db.databaseName;
      const collections = await mongoose.connection.db.listCollections().toArray();
      const stats: any = { connected: mongoose.connection.readyState === 1, databaseName: dbName, collections: [] };
      for (const col of collections) {
        const count = await mongoose.connection.db.collection(col.name).countDocuments();
        stats.collections.push({ name: col.name, count });
      }
      res.json(stats);
    } catch (error) {
      console.error('[debug] db-status:', error);
      res.status(500).json({ error: 'Debug query failed' });
    }
  });
} else {
  // Return 404 for debug endpoints in production
  app.get('/api/debug/*', (req, res) => {
    res.status(404).json({ error: 'Not found' });
  });
}

// Setup API routes
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/devices', deviceRoutes);
app.use('/api/device', wifiRoutes);
app.use('/api/manifolds', manifoldRoutes);
app.use('/api/valves', valveRoutes);
app.use('/api/components', componentRoutes);
app.use('/api/ttn', ttnRoutes);   // its webhooks are mounted above, before CORS and auth
app.use('/api/network-devices', networkDeviceRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/roles', roleRoutes);
app.use('/api/teams', teamRoutes);
app.use('/api/activity-logs', activityLogRoutes);
app.use('/api/console/dashboards', consoleDashboardRoutes);
app.use('/api/controllers', controllerRoutes);
app.use('/api/ground-monitoring/calibration', groundCalibrationRoutes);
app.use('/api/ground-monitoring', groundMonitoringRoutes);   // /status, /command
app.use('/api/hierarchy', hierarchyRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/board-profiles', boardProfileRoutes);
app.use('/api/provisioning-tokens', provisioningTokenRoutes);

// Final error handler (OPS-07): malformed JSON, oversized bodies, refused CORS origins and any error
// a route passes to next() get a JSON answer without internal details; the error is logged here.
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);   // Express closes the half-sent response
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'INVALID_JSON', message: 'The request body is not valid JSON' });
    return;
  }
  if (err?.type === 'entity.too.large') {
    res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', message: 'The request body is too large' });
    return;
  }
  if (typeof err?.message === 'string' && (err.message.startsWith('CORS') || err.message === 'Not allowed by CORS')) {
    res.status(403).json({ error: 'CORS_REFUSED', message: 'Origin not allowed' });
    return;
  }
  console.error(`[HTTP] Unhandled error on ${req.method} ${req.originalUrl}:`, err);
  res.status(500).json({ error: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred' });
});

// ============================================================
// ===== SERVER STARTUP =====
// ============================================================

async function startServer() {
  // Connect to MongoDB first
  try {
    console.log('Connecting to MongoDB...');
    await mongoose.connect(config.mongodbUri);
    // Fleet commissioning: seed the firmware's own board profile (SPACEIOT_4G_IO v1.0) once.
    try {
      const seeded = await ensureDefaultBoardProfile();
      if (seeded === 'created') console.log('[BoardProfiles] Seeded default profile SPACEIOT_4G_IO v1.0');
    } catch (err) {
      console.error('[BoardProfiles] Could not seed the default board profile:', err);
    }
    // Phase 2C: keep the legacy DeviceData TTL in line with DEVICE_DATA_RETENTION_DAYS (metadata only).
    try {
      const retention = await syncDeviceDataRetention(DeviceData.collection as any, mongoose.connection.db as any);
      const days = deviceDataRetentionDays();
      console.log(`[DeviceData] Retention: ${days > 0 ? `${days} days` : 'disabled (kept forever)'} (${retention})`);
    } catch (err) {
      console.error('[DeviceData] Could not check the retention index:', err);
    }
    console.log('Connected to MongoDB');
    // SEC-14: the system configuration document is created here, never by the public GET.
    try {
      if ((await ensureSystemConfig()) === 'created') console.log('[SystemConfig] Seeded default configuration');
    } catch (err) {
      console.error('[SystemConfig] Could not seed the default configuration:', err);
    }
    await seedDefaultRoles();
  } catch (mongoErr) {
    console.error('MongoDB connection error:', mongoErr);
    throw mongoErr; // Fail startup if MongoDB is unavailable
  }

  // Initialize MQTT
  await setupMqtt();

  // Store Socket.io instance in app for webhook routes
  app.set('io', io);

  // 4G controller service — SINGLE BACKEND INSTANCE ONLY (state, timers and Socket.io
  // rooms are process-local). Commands are published once at QoS 0 and never replayed.
  const isBrokerConnected = (): boolean => {
    if (config.mqttMode === 'aws') return awsIotService.isConnected();
    const client = app.get('mqttClient');
    if (!client) return false;
    return typeof client.connected === 'function' ? !!client.connected() : !!client.connected;
  };
  // Phase 2A alarm engine: room-scoped events; e-mail only with real SMTP (never the test fallback).
  controllerAlarmEngine.init({
    emit: (room, event, data) => { io.to(room).emit(event, data); },
    notify: isSmtpConfigured() ? (alarm, recipient) => sendAlarmEmail(recipient.email, alarm) : null,
  });
  provisioningInbox.init((room, event, data) => { io.to(room).emit(event, data); });
  controllerService.init({
    isBrokerConnected,
    alarms: controllerAlarmEngine,
    emit: (room, event, data) => { io.to(room).emit(event, data); },
    publish: (topic, payload) => new Promise<void>((resolve, reject) => {
      if (!isBrokerConnected()) return reject(new Error('MQTT client not connected'));
      // Controller commands are ALWAYS QoS 0 (no replay after reconnect). The generic AWS wrapper
      // stored in app 'mqttClient' upgrades qos 0 to 1, so AWS mode publishes directly at QoS 0.
      if (config.mqttMode === 'aws') {
        awsIotService.publish(topic, payload, 0).then(resolve, reject);
        return;
      }
      const client = app.get('mqttClient');
      if (!client) return reject(new Error('MQTT client not connected'));
      client.publish(topic, payload, { qos: 0, retain: false }, (err?: Error) => (err ? reject(err) : resolve()));
    }),
  });
  try {
    await controllerService.start();
  } catch (err) {
    console.error('[Controllers] Failed to start controller service:', err);
  }
  console.log(`[Controllers] 4G controller commands are ${commandsEnabled() ? 'ENABLED' : 'DISABLED (CONTROLLER_COMMANDS_ENABLED is not "true")'}`);
  if (config.mqttMode !== 'local') {
    console.log(`[Controllers] External-broker controller state subscription is ${controllerSubscriptionEnabled() ? 'ENABLED' : 'DISABLED (CONTROLLER_MQTT_SUBSCRIBE is not "true")'}`);
  }
  console.log('[Controllers] Single-instance mode: multi-instance deployment is not supported for 4G controllers');

  // Initialize separate GSM MQTT service
setGsmMessageHandler(handleMqttMessage);
connectGsmMqtt();

console.log('[GSM] Separate MQTT service initialized');

  // Ground Monitoring (GLT500T controllers) on the private HiveMQ Cloud broker: GROUND_MQTT_* env.
  groundMonitoringService.start({
    emit: (room, event, data) => { io.to(room).emit(event, data); },
    audit: logActivity,
    // Permanent historian for Reports › Groundwater Monitoring (throttled; never blocks live data).
    persist: persistGroundTelemetry,
  });

  // Initialize TTN MQTT connections for all active apps with stored API keys
  ttnMqttService.setSocketIO(io);

  try {
    const ttnApps = await TTNApplication.find({ isActive: true }).select('+apiKeyEncrypted');
    const appsToConnect = ttnApps
      .filter((app) => app.apiKeyEncrypted)
      .map((app) => ({
        region: app.ttnRegion,
        applicationId: app.applicationId,
        apiKey: app.getApiKey()!,
      }));

    if (appsToConnect.length > 0) {
      await ttnMqttService.connectAll(appsToConnect);
    } else {
      console.log('[TTN] No applications with stored API keys found');
    }
  } catch (err) {
    console.warn('[TTN] Error connecting MQTT on startup:', err);
  }

  // Background sweeps (all tracked in `intervals` for shutdown).
  const guarded = (name: string, fn: () => Promise<unknown>) => {
    let running = false;
    return () => {
      if (running) return;   // never overlap a slow sweep with the next tick
      running = true;
      fn().catch((err) => console.error(`[${name}] sweep error:`, err)).finally(() => { running = false; });
    };
  };
  // Legacy device offline detection from MongoDB lastSeen (OPS-05): survives restarts.
  const offlineSweep = guarded('Devices', () => markSilentDevicesOffline({ emit: emitToRoom }));
  intervals.push(setInterval(offlineSweep, DEVICE_OFFLINE_SWEEP_INTERVAL_MS));
  // Valve commands without an ACK → EXPIRED, announced with `commandStatus`.
  intervals.push(setInterval(guarded('ValveCommands', () => expireValveCommands({ emit: emitToRoom })), 60_000));
  // Valve auto-off (SCADA-01): DB-backed, never an in-memory timer. The first run, shortly after
  // startup (once the MQTT publisher is connected), reconciles timed ONs that fell due while the
  // server was down.
  const autoOffSweep = guarded('ValveAutoOff', async () => {
    const sent = await runValveAutoOffSweep({ publisher: app.get('mqttClient'), emit: emitToRoom });
    if (sent.length > 0) console.log(`[ValveAutoOff] ${sent.length} auto-OFF command(s): ${sent.map((r) => r.status).join(', ')}`);
  });
  timeouts.push(setTimeout(autoOffSweep, 2_000));
  intervals.push(setInterval(autoOffSweep, AUTO_OFF_SWEEP_INTERVAL_MS));
  // Periodic TTN sync every 5 minutes; one client per application (SEC-03).
  intervals.push(setInterval(guarded('TTN Sync', () => syncAllTTNApplications()), 5 * 60 * 1000));

  // Start HTTP server
  httpServer.listen(config.port, '0.0.0.0', () => {
    console.log(`Server running on port ${config.port}`);
    console.log(`  - Local:   http://localhost:${config.port}`);
    console.log(`  - Network: http://0.0.0.0:${config.port}`);
    console.log(`  - Mode:    ${config.nodeEnv}`);
  });
}

// Graceful shutdown (OPS-06): stop the timers, close Socket.IO and the HTTP server (in-flight
// requests finish), the MQTT clients / broker, GSM and TTN connections, then MongoDB. A hard timeout
// guarantees the process exits even if something hangs.
const SHUTDOWN_TIMEOUT_MS = 10_000;
let shuttingDown = false;

const withTimeout = (label: string, p: Promise<unknown>, ms = 5_000) =>
  Promise.race([
    p.catch((err) => console.error(`[Shutdown] ${label}:`, err)),
    new Promise((resolve) => setTimeout(() => { console.warn(`[Shutdown] ${label}: timed out`); resolve(undefined); }, ms).unref()),
  ]);

const endMqttClient = (client: mqtt.MqttClient | null) =>
  client ? new Promise<void>((resolve) => client.end(false, {}, () => resolve())) : Promise.resolve();

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down gracefully...`);
  const hardStop = setTimeout(() => {
    console.error(`[Shutdown] Did not finish within ${SHUTDOWN_TIMEOUT_MS} ms; exiting.`);
    process.exit(exitCode || 1);
  }, SHUTDOWN_TIMEOUT_MS);
  hardStop.unref();

  intervals.forEach(clearInterval);
  timeouts.forEach(clearTimeout);
  controllerService.stop();
  ttnMqttService.disconnect();
  disconnectGsmMqtt();
  groundMonitoringService.stop();

  // io.close() disconnects every socket and then closes the HTTP server (waits for in-flight requests).
  await withTimeout('HTTP / Socket.IO', new Promise<void>((resolve) => {
    io.close(() => resolve());
    httpServer.closeIdleConnections?.();
  }));
  console.log('HTTP server closed');

  if (config.mqttMode === 'aws') {
    await withTimeout('AWS IoT', awsIotService.disconnect());
  } else if (config.mqttMode === 'cloud') {
    await withTimeout('cloud MQTT', endMqttClient(cloudMqttClient));
  } else {
    await withTimeout('MQTT publisher', endMqttClient(mqttClient));
    if (mqttServer) await withTimeout('MQTT listener', new Promise<void>((resolve) => mqttServer!.close(() => resolve())));
    if (mqttTlsServer) await withTimeout('MQTT TLS listener', new Promise<void>((resolve) => mqttTlsServer!.close(() => resolve())));
    if (aedes) await withTimeout('MQTT broker', new Promise<void>((resolve) => aedes!.close(() => resolve())));
  }

  await withTimeout('MongoDB', mongoose.connection.close());
  console.log('MongoDB connection closed');
  clearTimeout(hardStop);
  process.exit(exitCode);
}

process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });

// OPS-07: never let a stray rejection or exception disappear silently. A rejection is logged; an
// uncaught exception leaves the process in an unknown state, so it is logged and the server shuts
// down (the platform restarts it).
process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught exception:', err);
  void shutdown('uncaughtException', 1);
});

// Start the server
startServer().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});

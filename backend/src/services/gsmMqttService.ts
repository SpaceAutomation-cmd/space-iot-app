import { randomBytes } from "crypto";
import mqtt, { IClientOptions, MqttClient } from "mqtt";

/**
 * GSM devices on a private HiveMQ Cloud cluster (gsm/{deviceId}/data|online|location).
 * Messages are handed to the handler registered by server.ts, which validates every payload
 * (parseGsmPayload) before storing or broadcasting it.
 *
 * Audit M6: TLS only (mqtts:// or wss://, plaintext mqtt:// / ws:// is refused), a random client id
 * per process so two instances (or a redeploy overlapping the old one) never kick each other off
 * the broker, and per-message logs only with DEBUG_MQTT_LOGS=true (audit L1).
 */

let gsmMqttClient: MqttClient | null = null;

type GsmMessageHandler = (topic: string, message: Buffer) => void | Promise<void>;

let gsmMessageHandler: GsmMessageHandler | null = null;

export const setGsmMessageHandler = (handler: GsmMessageHandler): void => {
  gsmMessageHandler = handler;
};

const debugMqttLogs = (): boolean => process.env.DEBUG_MQTT_LOGS === "true";

/** `spaceiot-backend-gsm-<12 hex>`; GSM_MQTT_CLIENT_ID, if set, is used as the prefix. */
export const gsmClientId = (prefix = process.env.GSM_MQTT_CLIENT_ID): string => {
  const base = (prefix ?? "").trim().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "spaceiot-backend-gsm";
  return `${base}-${randomBytes(6).toString("hex")}`;
};

export type GsmMqttConfig =
  | { ok: true; url: string; options: IClientOptions }
  | { ok: false; reason: string };

/** Builds the connection settings, or says why the GSM bridge must stay off. Never logs secrets. */
export const gsmMqttConfig = (env: NodeJS.ProcessEnv = process.env): GsmMqttConfig => {
  const url = env.GSM_MQTT_URL?.trim();
  const username = env.GSM_MQTT_USERNAME;
  const password = env.GSM_MQTT_PASSWORD;
  if (!url || !username || !password) {
    return { ok: false, reason: "GSM_MQTT_URL, GSM_MQTT_USERNAME and GSM_MQTT_PASSWORD are required" };
  }
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return { ok: false, reason: "GSM_MQTT_URL is not a valid URL" };
  }
  if (protocol !== "mqtts:" && protocol !== "wss:") {
    return { ok: false, reason: `GSM_MQTT_URL must use mqtts:// or wss:// (TLS); ${protocol}// is refused` };
  }
  return {
    ok: true,
    url,
    options: {
      clientId: gsmClientId(env.GSM_MQTT_CLIENT_ID),
      username,
      password,
      clean: true,
      connectTimeout: 30000,
      reconnectPeriod: 5000,
      keepalive: 60,
      rejectUnauthorized: true,
    },
  };
};

const GSM_TOPICS = ["gsm/+/data", "gsm/+/online", "gsm/+/location"];

export const connectGsmMqtt = (): void => {
  if (gsmMqttClient?.connected) {
    console.log("[GSM MQTT] Already connected");
    return;
  }

  const cfg = gsmMqttConfig();
  if (!cfg.ok) {
    console.error(`[GSM MQTT] Not connecting: ${cfg.reason}`);
    return;
  }

  console.log("[GSM MQTT] Connecting (TLS)...");
  gsmMqttClient = mqtt.connect(cfg.url, cfg.options);

  gsmMqttClient.on("connect", () => {
    console.log("[GSM MQTT] Connected");
    gsmMqttClient?.subscribe(GSM_TOPICS, { qos: 1 }, (err) => {
      if (err) console.error("[GSM MQTT] Subscription failed:", err.message);
      else console.log("[GSM MQTT] Subscribed to GSM topics:", GSM_TOPICS);
    });
  });

  gsmMqttClient.on("message", (topic, payload) => {
    if (debugMqttLogs()) console.log("[GSM MQTT] Message received:", topic);
    if (!gsmMessageHandler) {
      console.warn("[GSM MQTT] Message handler not registered yet");
      return;
    }
    try {
      Promise.resolve(gsmMessageHandler(topic, payload)).catch((error) => {
        console.error("[GSM MQTT] Message handler error:", error);
      });
    } catch (error) {
      console.error("[GSM MQTT] Message processing error:", error);
    }
  });

  gsmMqttClient.on("reconnect", () => { if (debugMqttLogs()) console.log("[GSM MQTT] Reconnecting..."); });
  gsmMqttClient.on("offline", () => { console.log("[GSM MQTT] Offline"); });
  gsmMqttClient.on("error", (error) => { console.error("[GSM MQTT] Error:", error.message); });
  gsmMqttClient.on("close", () => { if (debugMqttLogs()) console.log("[GSM MQTT] Connection closed"); });
};

const SAFE_DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const publishJson = (topic: string, body: unknown, what: string): boolean => {
  if (!gsmMqttClient?.connected) {
    console.error(`[GSM MQTT] Cannot publish ${what}: client disconnected`);
    return false;
  }
  gsmMqttClient.publish(topic, JSON.stringify(body), { qos: 1 }, (error) => {
    if (error) console.error(`[GSM MQTT] ${what} publish failed:`, error.message);
    else if (debugMqttLogs()) console.log(`[GSM MQTT] ${what} published:`, topic);
  });
  return true;
};

/** Publish a command to a GSM controller (gsm/{deviceId}/command). */
export const publishGsmCommand = (deviceId: string, command: unknown): boolean => {
  if (!SAFE_DEVICE_ID.test(deviceId)) return false;   // no wildcards / topic injection
  return publishJson(`gsm/${deviceId}/command`, command, "command");
};

/** Publish a calibration command (gsm/{deviceId}/calibration/cmd). */
export const publishGsmCalibration = (deviceId: string, calibration: unknown): boolean => {
  if (!SAFE_DEVICE_ID.test(deviceId)) return false;
  return publishJson(`gsm/${deviceId}/calibration/cmd`, calibration, "calibration");
};

export const disconnectGsmMqtt = (): void => {
  if (gsmMqttClient) {
    gsmMqttClient.end();
    gsmMqttClient = null;
    console.log("[GSM MQTT] Disconnected");
  }
};

import mqtt, { MqttClient } from "mqtt";

let gsmMqttClient: MqttClient | null = null;

type GsmMessageHandler = (
  topic: string,
  message: Buffer
) => void | Promise<void>;

let gsmMessageHandler: GsmMessageHandler | null = null;

export const setGsmMessageHandler = (
  handler: GsmMessageHandler
): void => {
  gsmMessageHandler = handler;
};

// Register GSM message handler
export const connectGsmMqtt = (): void => {
  // Read environment variables at connection time
  const GSM_MQTT_URL = process.env.GSM_MQTT_URL;
  const GSM_MQTT_USERNAME = process.env.GSM_MQTT_USERNAME;
  const GSM_MQTT_PASSWORD = process.env.GSM_MQTT_PASSWORD;

  const GSM_MQTT_CLIENT_ID: string =
    process.env.GSM_MQTT_CLIENT_ID || "spaceiot-backend-gsm";

  // Debug configuration (never prints credentials)
  console.log("[GSM MQTT CONFIG]", {
    URL: !!GSM_MQTT_URL,
    USERNAME: !!GSM_MQTT_USERNAME,
    PASSWORD: !!GSM_MQTT_PASSWORD,
  });

  if (gsmMqttClient?.connected) {
    console.log("[GSM MQTT] Already connected");
    return;
  }

  // Validate MQTT configuration
  if (
    !GSM_MQTT_URL ||
    !GSM_MQTT_USERNAME ||
    !GSM_MQTT_PASSWORD
  ) {
    console.error("[GSM MQTT] Missing configuration in .env");
    return;
  }

  console.log("[GSM MQTT] Connecting to HiveMQ Cloud...");

  // Connect to HiveMQ Cloud
  gsmMqttClient = mqtt.connect(GSM_MQTT_URL, {
    clientId: GSM_MQTT_CLIENT_ID,
    username: GSM_MQTT_USERNAME,
    password: GSM_MQTT_PASSWORD,
    clean: true,
    connectTimeout: 30000,
    reconnectPeriod: 5000,
    keepalive: 60,
  });

  // GSM MQTT Topics
  const GSM_TOPICS = [
    "gsm/+/data",
    "gsm/+/online",
    "gsm/+/location",
  ];

  // MQTT Connected
  gsmMqttClient.on("connect", () => {
    console.log("[GSM MQTT] Connected to HiveMQ Cloud");

    gsmMqttClient?.subscribe(
      GSM_TOPICS,
      { qos: 1 },
      (err) => {
        if (err) {
          console.error(
            "[GSM MQTT] Subscription failed:",
            err.message
          );
        } else {
          console.log(
            "[GSM MQTT] Subscribed to GSM topics:",
            GSM_TOPICS
          );
        }
      }
    );
  });

  // Receive GSM MQTT messages
  gsmMqttClient.on("message", (topic, payload) => {
    console.log("[GSM MQTT] Message received:", topic);

    if (!gsmMessageHandler) {
      console.warn(
        "[GSM MQTT] Message handler not registered yet"
      );
      return;
    }

    try {
      Promise.resolve(
        gsmMessageHandler(topic, payload)
      ).catch((error) => {
        console.error(
          "[GSM MQTT] Message handler error:",
          error
        );
      });
    } catch (error) {
      console.error(
        "[GSM MQTT] Message processing error:",
        error
      );
    }
  });

  // Reconnection
  gsmMqttClient.on("reconnect", () => {
    console.log("[GSM MQTT] Reconnecting...");
  });

  // Offline
  gsmMqttClient.on("offline", () => {
    console.log("[GSM MQTT] Offline");
  });

  // Error
  gsmMqttClient.on("error", (error) => {
    console.error("[GSM MQTT] Error:", error.message);
  });

  // Connection closed
  gsmMqttClient.on("close", () => {
    console.log("[GSM MQTT] Connection closed");
  });
};

// Telemetry handler (currently reserved for future use)
const handleGsmTelemetry = (
  topic: string,
  message: string
): void => {
  try {
    const data = JSON.parse(message);

    console.log("[GSM MQTT] Telemetry:", data);

    // TODO: Save telemetry to MongoDB
    // TODO: Update registered device
    // TODO: Emit live data to SCADA frontend
  } catch (error) {
    console.error(
      "[GSM MQTT] Invalid telemetry JSON:",
      error
    );
  }
};

// Online/offline status handler (currently reserved for future use)
const handleGsmOnlineStatus = (
  topic: string,
  message: string
): void => {
  console.log(
    "[GSM MQTT] Device status:",
    topic,
    message
  );

  // TODO: Update device status in MongoDB
  // TODO: Emit device status to SCADA frontend
};

// Location handler (currently reserved for future use)
const handleGsmLocation = (
  topic: string,
  message: string
): void => {
  try {
    const location = JSON.parse(message);

    console.log("[GSM MQTT] Device location:", location);

    // TODO: Save location to MongoDB
    // TODO: Emit location to SCADA frontend
  } catch (error) {
    console.error(
      "[GSM MQTT] Invalid location JSON:",
      error
    );
  }
};

// Publish command to GSM controller
export const publishGsmCommand = (
  deviceId: string,
  command: unknown
): boolean => {
  if (!gsmMqttClient?.connected) {
    console.error(
      "[GSM MQTT] Cannot publish: Client disconnected"
    );
    return false;
  }

  const topic = `gsm/${deviceId}/command`;

  gsmMqttClient.publish(
    topic,
    JSON.stringify(command),
    { qos: 1 },
    (error) => {
      if (error) {
        console.error(
          "[GSM MQTT] Publish failed:",
          error.message
        );
      } else {
        console.log(
          "[GSM MQTT] Command published:",
          topic
        );
      }
    }
  );

  return true;
};

// Publish calibration command
export const publishGsmCalibration = (
  deviceId: string,
  calibration: unknown
): boolean => {
  if (!gsmMqttClient?.connected) {
    console.error(
      "[GSM MQTT] Cannot publish calibration: Client disconnected"
    );
    return false;
  }

  const topic = `gsm/${deviceId}/calibration/cmd`;

  gsmMqttClient.publish(
    topic,
    JSON.stringify(calibration),
    { qos: 1 },
    (error) => {
      if (error) {
        console.error(
          "[GSM MQTT] Calibration publish failed:",
          error.message
        );
      } else {
        console.log(
          "[GSM MQTT] Calibration published:",
          topic
        );
      }
    }
  );

  return true;
};

// Disconnect GSM MQTT service
export const disconnectGsmMqtt = (): void => {
  if (gsmMqttClient) {
    gsmMqttClient.end();
    gsmMqttClient = null;

    console.log("[GSM MQTT] Disconnected");
  }
};
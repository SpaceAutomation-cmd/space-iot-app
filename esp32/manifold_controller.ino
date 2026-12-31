/**
 * ESP32 Manifold Controller for MANIFOLD-27 System
 *
 * Features:
 * - Controls 4 solenoid valves via relay modules
 * - Dynamic GPIO configuration loaded from server
 * - MQTT communication for real-time control
 * - Status publishing every 5 seconds
 * - Command acknowledgment system
 * - Heartbeat for online presence detection
 * - Cycle count tracking per valve
 * - Fault detection and alarm generation
 *
 * Valve safety (spaceiot_valve_guard.h; a separate task, so it also works while the main loop is
 * busy with Wi-Fi or the broker):
 * - every valve is OFF as soon as the board starts
 * - every ON ends by itself: after its duration, and at the latest 4 hours after the first ON (MAX_ON)
 * - all valves go OFF 5 minutes after the broker connection is lost (SPACEIOT_FAILSAFE_AFTER_S)
 * - only a fresh ON is accepted: not an old, retained or repeated one, and none from before a restart
 *
 * Hardware Requirements:
 * - ESP32 DevKit
 * - 4-Channel Relay Module (Active LOW)
 * - 12V Power Supply for valves
 * - MANIFOLD-27 with 4 solenoid valves
 *
 * Wiring:
 * - Relay CH1-CH4 → ESP32 GPIO (configured via server)
 * - Relay VCC → 5V
 * - Relay GND → GND
 * - Valve Solenoids → Relay NO (Normally Open)
 * - 12V Supply → Common terminal on relays
 *
 * MQTT authentication (backend services/mqttAcl.ts — anonymous clients are refused):
 * - client ID = username = DEVICE_ID: the 24-hex Device _id returned by POST /api/devices/register
 * - password = the device apiKey returned once by the same call
 * - the manifold must be linked to this device (Manifold.esp32DeviceId = DEVICE_ID)
 * Put the values in device_secrets.h next to this sketch (never commit it):
 *   #define SPACEIOT_DEVICE_ID      "<24-hex device id>"
 *   #define SPACEIOT_DEVICE_API_KEY "<api key>"
 *   #define SPACEIOT_MANIFOLD_CODE  "<manifold code, e.g. MANIFOLD-A1>"
 * or store them in Preferences ("manifold" namespace: device_id, api_key, manifold_code).
 *
 * MQTT Topics (MANIFOLD_ID = the manifold CODE, Manifold.manifoldId):
 * - Subscribe: manifolds/{MANIFOLD_ID}/command   valve ON/OFF (+ duration), ACKed on /ack
 * - Subscribe: manifolds/{MANIFOLD_ID}/config    {type:"MODE"|"ALARM_CONFIG"|"AUTO_OFF_TIMER", valveNumber, ...}
 * - Publish: manifolds/{MANIFOLD_ID}/status
 * - Publish: manifolds/{MANIFOLD_ID}/ack
 * - Publish: manifolds/{MANIFOLD_ID}/online      "true" (retained), last will "false"
 */

#include <WiFi.h>
#include <PubSubClient.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <Preferences.h>

// ============================
// Configuration
// ============================

#if __has_include("device_secrets.h")
#include "device_secrets.h"
#endif
#ifndef SPACEIOT_DEVICE_ID
#define SPACEIOT_DEVICE_ID ""          // 24-hex Device _id (POST /api/devices/register)
#endif
#ifndef SPACEIOT_DEVICE_API_KEY
#define SPACEIOT_DEVICE_API_KEY ""     // apiKey from the same registration (MQTT password)
#endif
#ifndef SPACEIOT_MANIFOLD_CODE
#define SPACEIOT_MANIFOLD_CODE ""      // manifold code; the server config may also supply it
#endif
#include "spaceiot_secure_transport.h"   // HTTPS / MQTT over TLS with the certificate verified (M-09)
#include "spaceiot_device_safety.h"      // valve pin map checks, glitch-free outputs, watchdog (F-02)
#include "spaceiot_valve_guard.h"        // valve timers, fresh-ON check, messages (N-01, N-02, N-03)
// Backend and broker (M-09): HTTPS and MQTT over TLS with the certificate verified
// (spaceiot_secure_transport.h). Override in device_secrets.h; the broker host must be a DNS
// name its certificate covers. Plain 1883 / http:// only with SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY.
#ifndef SPACEIOT_BACKEND_URL
#define SPACEIOT_BACKEND_URL "https://api.spaceautotech.com"
#endif
#ifndef SPACEIOT_MQTT_HOST
#define SPACEIOT_MQTT_HOST "api.spaceautotech.com"
#endif

// Device Identification
String DEVICE_ID = "";       // Mongo Device _id: MQTT client ID and username
String DEVICE_API_KEY = "";  // MQTT password (never printed)
String MANIFOLD_ID = "";     // manifold CODE (topic segment)

// Network Configuration
String WIFI_SSID = "";
String WIFI_PASSWORD = "";
String SERVER_URL = SPACEIOT_BACKEND_URL;
String MQTT_SERVER = SPACEIOT_MQTT_HOST;
int MQTT_PORT = SPACEIOT_MQTT_DEFAULT_PORT;   // 8883 (TLS)

// GPIO Pins for Valves (Dynamic - loaded from server)
int VALVE_PINS[4] = {12, 13, 14, 15};  // Default pins; replaced by the last map the server sent
int pendingPins[4];                    // new map waiting for every valve to be OFF
bool pinsPending = false;

// The relay module is active LOW (see the header): LOW = valve ON, HIGH = valve OFF.
const int RELAY_ON = LOW;
const int RELAY_OFF = HIGH;

// ---- Shared by the main loop and the valve task: touch these only while holding a ValveLock. ----
// Never do Wi-Fi, MQTT, HTTP, Preferences (flash) or Serial work while holding it. VALVE_PINS is
// written only by the main loop, under the lock.
SemaphoreHandle_t valveMutex = NULL;
struct ValveLock {
  ValveLock() { xSemaphoreTake(valveMutex, portMAX_DELAY); }
  ~ValveLock() { xSemaphoreGive(valveMutex); }
};
void driveRelay(int index, bool on) { digitalWrite(VALVE_PINS[index], on ? RELAY_ON : RELAY_OFF); }
spaceiot::ValveBank valveBank(driveRelay, SPACEIOT_FAILSAFE_AFTER_S * 1000UL);
bool valvesChangedByTask = false;   // the task switched a valve OFF: the main loop reports it
// ---- End of shared state ----

const uint32_t VALVE_TASK_PERIOD_MS = 50;

spaceiot::OnGuard onGuard;   // main loop only

// Valve settings, used by the main loop only
struct Valve {
  bool manualOverride;
  bool autoMode;                // MODE from manifolds/{id}/config: true = AUTO, false = MANUAL
  // ALARM_CONFIG from manifolds/{id}/config. Evaluated locally for metric "runtime"
  // (seconds ON) and "status"; other metrics are evaluated by the backend.
  bool alarmEnabled;
  bool alarmThresholdRule;      // ruleType THRESHOLD (else STATUS)
  bool alarmMetricRuntime;      // metric "runtime"
  char alarmOperator[3];        // > < >= <= == !=
  float alarmThreshold;
  bool alarmTriggerOff;         // triggerStatus "OFF" (else "FAULT")
  bool alarmActive;
  unsigned long timerSec;       // AUTO_OFF_TIMER from config (the backend's per-valve default;
                                // each ON command still carries its own "duration")
};

Valve valves[4];

// Timing Configuration
const unsigned long STATUS_PUBLISH_INTERVAL = 5000;  // 5 seconds
const unsigned long HEARTBEAT_INTERVAL = 10000;      // 10 seconds
const unsigned long WIFI_RECONNECT_INTERVAL = 30000; // 30 seconds
const unsigned long CONFIG_FETCH_INTERVAL = 60000;   // 1 minute
const unsigned long CLOCK_RETRY_INTERVAL = 15000;    // until the server time is known (no ON before that)
const unsigned long MQTT_RETRY_INTERVAL = 5000;      // 5 seconds

// Timers
unsigned long lastStatusPublish = 0;
unsigned long lastHeartbeat = 0;
unsigned long lastWiFiCheck = 0;
unsigned long lastConfigFetch = 0;
unsigned long lastMqttAttempt = 0;

// Objects
spaceiot::NetClient wifiClient;   // WiFiClientSecure unless SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY
PubSubClient mqttClient(wifiClient);
Preferences preferences;

// ============================
// Setup
// ============================

void setup() {
  // Outputs first, before anything slow: every valve OFF on the last pin map received from the
  // server, else on the default pins.
  preferences.begin("manifold", false);
  loadValvePins();
  initializeValves();
  startValveTask();

  Serial.begin(115200);
  delay(1000);

  Serial.println("\n\n=================================");
  Serial.println("ESP32 Manifold Controller v1.0");
  Serial.println("MANIFOLD-27 System");
  Serial.println("=================================\n");

  // Load WiFi credentials from preferences
  loadWiFiCredentials();

  // Load or generate Device ID
  loadDeviceID();

  printValvePins();

  // Connect to WiFi
  connectWiFi();

  // Fetch configuration from server
  fetchManifoldConfig();

  // Setup MQTT (broker certificate verified, M-09)
  spaceiot::secureClient(wifiClient);
  mqttClient.setServer(MQTT_SERVER.c_str(), MQTT_PORT);
  mqttClient.setCallback(mqttCallback);
  limitHandshake(wifiClient);
  mqttClient.setKeepAlive(30);       // a dead connection is noticed within about a minute
  mqttClient.setSocketTimeout(15);
  if (!mqttClient.setBufferSize(spaceiot::MQTT_BUFFER_BYTES)) Serial.println("✗ No memory for the MQTT buffer");

  // Connect to MQTT
  connectMQTT();

  Serial.println("\n✓ System initialized successfully");
  Serial.println("✓ Ready to receive commands\n");
}

// ============================
// Main Loop
// ============================

void loop() {
  unsigned long currentMillis = millis();
  spaceiot::feedWatchdog();

  // Maintain WiFi connection
  if (currentMillis - lastWiFiCheck >= WIFI_RECONNECT_INTERVAL) {
    lastWiFiCheck = currentMillis;
    if (WiFi.status() != WL_CONNECTED) {
      Serial.println("WiFi disconnected. Reconnecting...");
      connectWiFi();
    }
  }

  // Maintain MQTT connection
  if (!mqttClient.connected() && currentMillis - lastMqttAttempt >= MQTT_RETRY_INTERVAL) {
    connectMQTT();
    lastMqttAttempt = millis();
  }
  if (mqttClient.loop()) {
    ValveLock lock;
    valveBank.linkSeen(millis());
  }

  // Report valves that the valve task switched OFF. Offline, the status sent after the
  // reconnect carries the same state and reason.
  reportTaskChanges();

  // Publish status periodically
  if (currentMillis - lastStatusPublish >= STATUS_PUBLISH_INTERVAL) {
    lastStatusPublish = currentMillis;
    publishStatus();
  }

  // Publish heartbeat
  if (currentMillis - lastHeartbeat >= HEARTBEAT_INTERVAL) {
    lastHeartbeat = currentMillis;
    publishHeartbeat();
  }

  // Fetch configuration periodically
  if (currentMillis - lastConfigFetch >= (onGuard.synced() ? CONFIG_FETCH_INTERVAL : CLOCK_RETRY_INTERVAL)) {
    lastConfigFetch = currentMillis;
    fetchManifoldConfig();
  }

  // Apply a new pin map once no valve is running
  if (pinsPending && !anyValveEnergised()) {
    pinsPending = false;
    updateValvePins(pendingPins);
  }

  // Monitor valve health
  checkValveHealth();

  delay(10);
}

// ============================
// Valve Task
// ============================

/** Ends every ON on time, also while the main loop waits for Wi-Fi, the broker or the server. */
void valveTask(void*) {
  esp_task_wdt_add(NULL);
  for (;;) {
    {
      ValveLock lock;
      if (valveBank.tick(millis())) valvesChangedByTask = true;
    }
    spaceiot::feedWatchdog();
    vTaskDelay(pdMS_TO_TICKS(VALVE_TASK_PERIOD_MS));
  }
}

/** The watchdog monitors this (main loop) task and the valve task. Without the task no valve may run. */
void startValveTask() {
  valveMutex = xSemaphoreCreateMutex();
  spaceiot::beginWatchdog();
  // Above the main loop (priority 1), so that it is never kept waiting.
  if (valveMutex == NULL || xTaskCreate(valveTask, "valves", 3072, NULL, 3, NULL) != pdPASS) {
    delay(1000);
    ESP.restart();
  }
}

/** Uptime that does not wrap after 49 days like millis(). */
uint64_t uptimeMs() { return (uint64_t)esp_timer_get_time() / 1000; }

/** A server time in ms since 1970, 0 when it is missing or not a number. */
uint64_t serverMs(double value) { return value > 0 && value < 9e15 ? (uint64_t)value : 0; }

/** The default TLS handshake limit equals the watchdog time. */
void limitHandshake(spaceiot::NetClient& client) {
#if SPACEIOT_MQTT_TLS
  client.setHandshakeTimeout(20);
#else
  (void)client;
#endif
}

void reportTaskChanges() {
  bool changed;
  spaceiot::ValveState now[4];
  {
    ValveLock lock;
    changed = valvesChangedByTask;
    valvesChangedByTask = false;
    valveBank.copyTo(now);
  }
  if (!changed) return;
  for (int i = 0; i < 4; i++) {
    if (!now[i].on) Serial.printf("⏱ Valve %d is OFF (%s)\n", i + 1, spaceiot::offReasonName(now[i].offReason));
  }
  publishStatus();
}

// ============================
// WiFi Functions
// ============================

void loadWiFiCredentials() {
  WIFI_SSID = preferences.getString("wifi_ssid", "");
  WIFI_PASSWORD = preferences.getString("wifi_pass", "");

  if (WIFI_SSID.length() == 0) {
    Serial.println("⚠ No WiFi credentials found in memory");
    Serial.println("Please configure via HTTP AP mode or update code");
    // You can implement AP mode for WiFi configuration here
  }
}

void connectWiFi() {
  if (WIFI_SSID.length() == 0) {
    Serial.println("✗ Cannot connect to WiFi - no credentials");
    return;
  }

  Serial.print("Connecting to WiFi: ");
  Serial.println(WIFI_SSID);

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID.c_str(), WIFI_PASSWORD.c_str());

  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 30) {
    delay(500);
    spaceiot::feedWatchdog();
    Serial.print(".");
    attempts++;
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\n✓ WiFi Connected");
    Serial.print("IP Address: ");
    Serial.println(WiFi.localIP());
  } else {
    Serial.println("\n✗ WiFi Connection Failed");
  }
}

// ============================
// MQTT Functions
// ============================

void connectMQTT() {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("✗ Cannot connect to MQTT - WiFi not connected");
    return;
  }

  if (MANIFOLD_ID.length() == 0) {
    Serial.println("✗ Cannot connect to MQTT - no MANIFOLD_ID");
    return;
  }

  if (!isDeviceObjectId(DEVICE_ID) || DEVICE_API_KEY.length() == 0) {
    // The broker refuses anonymous / unregistered clients (backend services/mqttAcl.ts).
    Serial.println("✗ Cannot connect to MQTT - set SPACEIOT_DEVICE_ID (24-hex) and SPACEIOT_DEVICE_API_KEY");
    return;
  }

  Serial.print("Connecting to MQTT broker: ");
  Serial.println(MQTT_SERVER);

  String onlineTopic = "manifolds/" + MANIFOLD_ID + "/online";

  // One attempt per call; loop() tries again. client ID = username = DEVICE_ID, password = apiKey;
  // the last will marks the manifold offline.
  spaceiot::feedWatchdog();
  const bool connected = mqttClient.connect(DEVICE_ID.c_str(), DEVICE_ID.c_str(), DEVICE_API_KEY.c_str(),
                                            onlineTopic.c_str(), 0, true, "false");
  spaceiot::feedWatchdog();
  if (!connected) {
    // rc 4/5 = bad credentials / not authorized: check DEVICE_ID, API key and the manifold link.
    Serial.print("✗ MQTT Connection failed, rc=");
    Serial.println(mqttClient.state());
    return;
  }

  Serial.println("✓ MQTT Connected");
  onGuard.connected(uptimeMs());   // before subscribing: a retained or queued ON is older than this
  {
    ValveLock lock;
    valveBank.linkSeen(millis());
  }

  // Valve commands and valve MODE / ALARM_CONFIG changes
  String commandTopic = "manifolds/" + MANIFOLD_ID + "/command";
  String configTopic  = "manifolds/" + MANIFOLD_ID + "/config";
  mqttClient.subscribe(commandTopic.c_str());
  mqttClient.subscribe(configTopic.c_str());
  Serial.print("✓ Subscribed to: ");
  Serial.print(commandTopic);
  Serial.print(", ");
  Serial.println(configTopic);

  // Publish online status, then the real valve states with the reason of every OFF
  publishHeartbeat();
  publishStatus();
}

bool isDeviceObjectId(const String& id) {
  if (id.length() != 24) return false;
  for (unsigned int i = 0; i < id.length(); i++) {
    if (!isxdigit((unsigned char)id[i])) return false;
  }
  return true;
}

bool topicEndsWith(const char* topic, const char* suffix) {
  size_t t = strlen(topic), s = strlen(suffix);
  return t >= s && strcmp(topic + t - s, suffix) == 0;
}

/** manifolds/{id}/config: {"type":"MODE","valveNumber":n,"mode":"AUTO"|"MANUAL"} or
 *  {"type":"ALARM_CONFIG","valveNumber":n,"alarmConfig":{enabled,ruleType,metric,operator,threshold,triggerStatus}} */
void handleConfigMessage(JsonDocument& doc) {
  String type = doc["type"] | "";
  int valveNumber = doc["valveNumber"] | 0;
  if (valveNumber < 1 || valveNumber > 4) {
    Serial.println("✗ Config ignored: invalid valve number");
    return;
  }
  Valve& v = valves[valveNumber - 1];
  char key[16];

  if (type == "MODE") {
    String mode = doc["mode"] | "";
    if (mode != "AUTO" && mode != "MANUAL") { Serial.println("✗ Config ignored: invalid mode"); return; }
    v.autoMode = (mode == "AUTO");
    v.manualOverride = !v.autoMode;
    snprintf(key, sizeof(key), "mode%d", valveNumber);
    preferences.putBool(key, v.autoMode);
    Serial.printf("✓ Valve %d mode → %s\n", valveNumber, mode.c_str());

  } else if (type == "ALARM_CONFIG") {
    JsonObject a = doc["alarmConfig"];
    if (a.isNull()) { Serial.println("✗ Config ignored: no alarmConfig"); return; }
    String ruleType = a["ruleType"] | "STATUS";
    String metric = a["metric"] | "status";
    String op = a["operator"] | "==";
    String trigger = a["triggerStatus"] | "FAULT";
    if (op != ">" && op != "<" && op != ">=" && op != "<=" && op != "==" && op != "!=") {
      Serial.println("✗ Config ignored: invalid operator");
      return;
    }
    v.alarmEnabled = a["enabled"] | false;
    v.alarmThresholdRule = (ruleType == "THRESHOLD");
    v.alarmMetricRuntime = (metric == "runtime");
    strlcpy(v.alarmOperator, op.c_str(), sizeof(v.alarmOperator));
    v.alarmThreshold = a["threshold"] | 0.0f;
    v.alarmTriggerOff = (trigger == "OFF");
    v.alarmActive = false;
    Serial.printf("✓ Valve %d alarm → %s %s %s %.1f\n", valveNumber,
                  v.alarmEnabled ? "on" : "off", metric.c_str(), v.alarmOperator, v.alarmThreshold);

  } else if (type == "AUTO_OFF_TIMER") {
    long sec = doc["autoOffDurationSec"] | -1L;
    if (sec < 0) { Serial.println("✗ Config ignored: invalid autoOffDurationSec"); return; }
    v.timerSec = (unsigned long)sec > spaceiot::MAX_VALVE_ON_S ? spaceiot::MAX_VALVE_ON_S : (unsigned long)sec;
    snprintf(key, sizeof(key), "timer%d", valveNumber);
    preferences.putULong(key, v.timerSec);
    Serial.printf("✓ Valve %d auto-off timer → %lu s\n", valveNumber, v.timerSec);

  } else {
    Serial.println("✗ Config ignored: unknown type");
    return;
  }

  publishStatus();  // report the applied mode / alarm / timer state
}

void mqttCallback(char* topic, byte* payload, unsigned int length) {
  Serial.print("Message received on topic: ");
  Serial.println(topic);

  // Parse JSON payload
  StaticJsonDocument<512> doc;
  DeserializationError error = deserializeJson(doc, payload, length);

  if (error) {
    Serial.print("✗ JSON parsing failed: ");
    Serial.println(error.c_str());
    return;
  }

  if (topicEndsWith(topic, "/config")) {
    handleConfigMessage(doc);
    return;
  }
  if (!topicEndsWith(topic, "/command")) return;

  // Extract command details
  String commandId = doc["commandId"] | "";
  int valveNumber = doc["valveNumber"] | 0;
  String action = doc["action"] | "";
  uint64_t sentMs = serverMs(doc["timestamp"].as<double>());   // server time of the command
  // Seconds to stay ON; 0/absent = MAX_ON. Anything above the max is clamped.
  long durationRaw = doc["duration"] | 0;
  unsigned long durationSec = durationRaw > 0 ? (unsigned long)durationRaw : 0;
  if (durationSec > spaceiot::MAX_VALVE_ON_S) durationSec = spaceiot::MAX_VALVE_ON_S;

  Serial.println("Command Details:");
  Serial.print("  Command ID: ");
  Serial.println(commandId);
  Serial.print("  Valve: ");
  Serial.println(valveNumber);
  Serial.print("  Action: ");
  Serial.println(action);
  if (durationSec > 0) {
    Serial.print("  Duration: ");
    Serial.print(durationSec);
    Serial.println(" s");
  }

  // Validate valve number
  if (valveNumber < 1 || valveNumber > 4) {
    Serial.println("✗ Invalid valve number");
    publishAcknowledgment(commandId, valveNumber, action, false, "Invalid valve number");
    return;
  }

  // Execute command. OFF is never checked or refused.
  const int index = valveNumber - 1;
  if (action == "OFF") {
    onGuard.noteOff(index, sentMs, uptimeMs());
    {
      ValveLock lock;
      valveBank.turnOff(index, spaceiot::OFF_COMMAND, millis());
    }
    Serial.println("✓ Valve turned OFF");
    publishAcknowledgment(commandId, valveNumber, action, true, "Command executed successfully");

  } else if (action == "ON") {
    const spaceiot::OnGuard::Verdict verdict = onGuard.checkOn(index, sentMs, uptimeMs());
    if (verdict == spaceiot::OnGuard::REPEATED) {
      // Already answered. The status below tells the server the real state.
      Serial.println("Repeated ON ignored");
    } else if (verdict != spaceiot::OnGuard::FRESH) {
      Serial.println(spaceiot::OnGuard::message(verdict));
      publishAcknowledgment(commandId, valveNumber, action, false, spaceiot::OnGuard::message(verdict));
    } else {
      spaceiot::ValveBank::OnResult result;
      {
        ValveLock lock;
        result = valveBank.turnOn(index, durationSec * 1000UL, millis());
      }
      const bool done = result == spaceiot::ValveBank::ON_DONE;
      Serial.println(done ? "✓ Valve turned ON" : "✗ ON refused: 4 hour limit reached");
      publishAcknowledgment(commandId, valveNumber, action, done,
                            done ? "Command executed successfully" : "ON refused: 4 hour limit reached");
    }

  } else {
    Serial.println("✗ Unknown action");
    publishAcknowledgment(commandId, valveNumber, "", false, "Unknown action");
  }

  // Publish updated status immediately
  publishStatus();
}

// ============================
// Valve Control Functions
// ============================

/** Outputs OFF first; then the saved settings. Runs before the valve task exists, so no lock. */
void initializeValves() {
  for (int i = 0; i < 4; i++) spaceiot::beginOutput(VALVE_PINS[i], RELAY_OFF);

  for (int i = 0; i < 4; i++) {
    char key[16];
    snprintf(key, sizeof(key), "mode%d", i + 1);
    valves[i].autoMode = preferences.getBool(key, false);   // last MODE received (default MANUAL)
    valves[i].manualOverride = false;
    valves[i].alarmEnabled = false;
    valves[i].alarmThresholdRule = false;
    valves[i].alarmMetricRuntime = false;
    strlcpy(valves[i].alarmOperator, "==", sizeof(valves[i].alarmOperator));
    valves[i].alarmThreshold = 0;
    valves[i].alarmTriggerOff = false;
    valves[i].alarmActive = false;
    snprintf(key, sizeof(key), "timer%d", i + 1);
    valves[i].timerSec = preferences.getULong(key, 0);
  }
}

void printValvePins() {
  for (int i = 0; i < 4; i++) Serial.printf("  Valve %d → GPIO %d\n", i + 1, VALVE_PINS[i]);
}

/** The last pin map received from the server, so a restart without network keeps the right wiring. */
void loadValvePins() {
  int saved[4];
  if (preferences.getBytesLength("valve_pins") != sizeof(saved)) return;
  preferences.getBytes("valve_pins", saved, sizeof(saved));
  if (spaceiot::validValvePins(saved)) memcpy(VALVE_PINS, saved, sizeof(saved));
}

/** A FAULT valve is still energised, so only OFF counts as idle. */
bool anyValveEnergised() {
  ValveLock lock;
  return valveBank.anyOn();
}

/** The settings arrive every minute: act only on a real change, and never under a running valve. */
void handleServerPins(const int pins[4]) {
  pinsPending = false;
  switch (spaceiot::planValvePins(VALVE_PINS, pins, anyValveEnergised())) {
    case spaceiot::PINS_KEEP:
      break;
    case spaceiot::PINS_REJECT:
      Serial.println("✗ Pin map refused: needs 4 different output-capable GPIOs");
      break;
    case spaceiot::PINS_WAIT:
      memcpy(pendingPins, pins, sizeof(pendingPins));
      pinsPending = true;
      Serial.println("New pin map received; waiting for all valves to be OFF");
      break;
    case spaceiot::PINS_APPLY:
      updateValvePins(pins);
      break;
  }
}

/** Called only when every valve is OFF. Only the main loop switches valves ON, so they stay OFF here. */
void updateValvePins(const int pins[4]) {
  Serial.println("Updating valve GPIO pins...");
  {
    ValveLock lock;
    for (int i = 0; i < 4; i++) digitalWrite(VALVE_PINS[i], RELAY_OFF);
    for (int i = 0; i < 4; i++) {
      VALVE_PINS[i] = pins[i];
      spaceiot::beginOutput(VALVE_PINS[i], RELAY_OFF);
    }
  }
  printValvePins();

  // Save to preferences
  preferences.putBytes("valve_pins", VALVE_PINS, sizeof(VALVE_PINS));
}

/** ALARM_CONFIG runtime threshold (seconds ON), evaluated locally so it works offline. */
void checkValveHealth() {
  for (int i = 0; i < 4; i++) {
    Valve& v = valves[i];
    spaceiot::ValveState state;
    {
      ValveLock lock;
      state = valveBank.valve(i);
    }
    if (!state.on) { v.alarmActive = false; continue; }
    if (!v.alarmEnabled || !v.alarmThresholdRule || !v.alarmMetricRuntime || v.alarmActive) continue;

    float onSec = (uint32_t)(millis() - state.onSince) / 1000.0f;
    const char* op = v.alarmOperator;
    bool hit = (!strcmp(op, ">") && onSec > v.alarmThreshold) || (!strcmp(op, ">=") && onSec >= v.alarmThreshold) ||
               (!strcmp(op, "<") && onSec < v.alarmThreshold) || (!strcmp(op, "<=") && onSec <= v.alarmThreshold) ||
               (!strcmp(op, "==") && (long)onSec == (long)v.alarmThreshold) || (!strcmp(op, "!=") && (long)onSec != (long)v.alarmThreshold);
    if (!hit) continue;
    v.alarmActive = true;
    {
      ValveLock lock;
      if (v.alarmTriggerOff) valveBank.turnOff(i, spaceiot::OFF_ALARM, millis());
      else valveBank.setFault(i);   // the relay stays on; the valve timers keep running
    }
    Serial.printf("⚠ Alarm: Valve %d runtime %.0f s\n", i + 1, onSec);
    publishStatus();
  }
}

// ============================
// Publishing Functions
// ============================

/** Sends one message and says so when it could not be sent. */
bool publishMessage(const String& topic, const char* payload, size_t length) {
  spaceiot::feedWatchdog();
  const bool sent = length > 0 && spaceiot::fitsMqttBuffer(topic.length(), length) && mqttClient.publish(topic.c_str(), payload);
  spaceiot::feedWatchdog();
  if (sent) Serial.printf("📡 Published %u bytes to %s\n", (unsigned)length, topic.c_str());
  else Serial.printf("✗ Publish FAILED: %s, %u bytes (0 = too long), buffer %u, MQTT state %d\n",
                     topic.c_str(), (unsigned)length, (unsigned)mqttClient.getBufferSize(), mqttClient.state());
  return sent;
}

char messageBuffer[spaceiot::MQTT_BUFFER_BYTES];   // main loop only

void publishStatus() {
  if (!mqttClient.connected()) return;

  spaceiot::ValveState states[4];
  spaceiot::ValveInfo info[4];
  for (int i = 0; i < 4; i++) info[i] = {VALVE_PINS[i], valves[i].autoMode, valves[i].alarmActive, (uint32_t)valves[i].timerSec};
  uint32_t now;
  {
    ValveLock lock;
    valveBank.copyTo(states);
    now = millis();
  }
  size_t length = spaceiot::statusJson(messageBuffer, sizeof(messageBuffer), MANIFOLD_ID.c_str(), DEVICE_ID.c_str(), states, info, now);
  publishMessage("manifolds/" + MANIFOLD_ID + "/status", messageBuffer, length);
}

void publishAcknowledgment(const String& commandId, int valveNumber, const String& action, bool success, const char* message) {
  if (!mqttClient.connected()) return;

  size_t length = spaceiot::ackJson(messageBuffer, sizeof(messageBuffer), commandId.c_str(), MANIFOLD_ID.c_str(), DEVICE_ID.c_str(),
                                    valveNumber, action.c_str(), success, message, millis());
  publishMessage("manifolds/" + MANIFOLD_ID + "/ack", messageBuffer, length);
}

void publishHeartbeat() {
  if (!mqttClient.connected()) return;

  // The backend reads manifolds/{id}/online as the literal "true" / "false" (anything else is
  // treated as offline); the last will set in connectMQTT() publishes "false".
  String topic = "manifolds/" + MANIFOLD_ID + "/online";
  if (!mqttClient.publish(topic.c_str(), "true", true)) Serial.println("✗ Publish FAILED: online");
}

// ============================
// HTTP Configuration Functions
// ============================

void loadDeviceID() {
  // Identity issued by the backend (POST /api/devices/register). A MAC-derived ID (older
  // firmware) can never authenticate, so it is ignored in favour of the configured one.
  DEVICE_ID = preferences.getString("device_id", "");
  if (!isDeviceObjectId(DEVICE_ID)) DEVICE_ID = SPACEIOT_DEVICE_ID;
  DEVICE_ID.toLowerCase();
  DEVICE_API_KEY = preferences.getString("api_key", "");
  if (DEVICE_API_KEY.length() == 0) DEVICE_API_KEY = SPACEIOT_DEVICE_API_KEY;
  MANIFOLD_ID = preferences.getString("manifold_code", "");
  if (MANIFOLD_ID.length() == 0) MANIFOLD_ID = SPACEIOT_MANIFOLD_CODE;

  Serial.print("Device ID: ");
  Serial.println(isDeviceObjectId(DEVICE_ID) ? DEVICE_ID : String("(not set — see device_secrets.h)"));
  Serial.println(DEVICE_API_KEY.length() > 0 ? "API key: set" : "API key: NOT SET");
}

void fetchManifoldConfig() {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("✗ Cannot fetch config - WiFi not connected");
    return;
  }

  if (!isDeviceObjectId(DEVICE_ID) || DEVICE_API_KEY.length() == 0) {
    Serial.println("✗ Cannot fetch config - device ID or API key not set");
    return;
  }

  HTTPClient http;
  String url = SERVER_URL + "/api/manifolds/device-config";
  if (!spaceiot::urlAllowed(url.c_str())) {
    Serial.println("✗ Refusing a plain http:// server URL (set an https:// SPACEIOT_BACKEND_URL)");
    return;
  }
  spaceiot::NetClient httpsClient;
  spaceiot::secureClient(httpsClient);   // verify the backend certificate
  limitHandshake(httpsClient);

  Serial.print("Fetching configuration from: ");
  Serial.println(url);

  http.begin(httpsClient, url);
  http.addHeader("X-Device-Id", DEVICE_ID);
  http.addHeader("X-API-Key", DEVICE_API_KEY);

  spaceiot::feedWatchdog();
  const uint64_t askedAt = uptimeMs();
  int httpCode = http.GET();
  const uint64_t answeredAt = uptimeMs();
  spaceiot::feedWatchdog();

  if (httpCode == 200) {
    String payload = http.getString();
    Serial.println("✓ Configuration received");

    StaticJsonDocument<2048> doc;
    DeserializationError error = deserializeJson(doc, payload);

    if (!error) {
      // Server time, needed to tell a fresh ON from an old one
      if (!onGuard.setClock(serverMs(doc["serverTime"].as<double>()), askedAt, answeredAt)) {
        Serial.println("⚠ No usable server time in the settings (backend too old, or a slow answer)");
      }

      // Update manifold ID (keep the configured one if the server sends none)
      String code = doc["manifoldId"] | "";
      if (code.length() > 0 && code != MANIFOLD_ID) {
        MANIFOLD_ID = code;
        preferences.putString("manifold_code", MANIFOLD_ID);
        if (mqttClient.connected()) mqttClient.disconnect();  // resubscribe under the new code
      }
      Serial.print("Manifold ID: ");
      Serial.println(MANIFOLD_ID);

      // Update valve pins from configuration
      JsonArray valvesJson = doc["valves"];
      if (valvesJson.size() == 4) {
        int newPins[4] = {-1, -1, -1, -1};   // a missing valve or pin is refused
        for (JsonObject v : valvesJson) {
          int n = v["valveNumber"] | 0;
          if (n >= 1 && n <= 4) newPins[n - 1] = v["esp32PinNumber"] | -1;
        }
        handleServerPins(newPins);
      }

      Serial.println("✓ Configuration processed");
    } else {
      Serial.print("✗ JSON parsing error: ");
      Serial.println(error.c_str());
    }
  } else if (httpCode == 401) {
    Serial.println("✗ Settings refused: check SPACEIOT_DEVICE_ID and SPACEIOT_DEVICE_API_KEY");
  } else if (httpCode == 404) {
    Serial.println("⚠ No manifold found for this device");
    Serial.println("Please create a manifold in the web interface");
  } else {
    Serial.print("✗ HTTP error: ");
    Serial.println(httpCode);
  }

  http.end();
}

// ============================
// Utility Functions
// ============================

void printSystemInfo() {
  Serial.println("\n========== System Info ==========");
  Serial.print("Device ID: ");
  Serial.println(DEVICE_ID);
  Serial.print("Manifold ID: ");
  Serial.println(MANIFOLD_ID);
  Serial.print("WiFi SSID: ");
  Serial.println(WIFI_SSID);
  Serial.print("IP Address: ");
  Serial.println(WiFi.localIP());
  Serial.print("MQTT Server: ");
  Serial.println(MQTT_SERVER);
  Serial.println("=================================\n");
}

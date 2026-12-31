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
#include "spaceiot_device_safety.h"      // valve pin map checks, glitch-free outputs (F-02)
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

// Valve States
enum ValveStatus { OFF, ON, FAULT };
struct Valve {
  int pin;
  ValveStatus status;
  int cycleCount;
  unsigned long lastToggleTime;
  bool manualOverride;
  bool autoOffArmed;            // true while a timed ON is running
  unsigned long autoOffDeadline; // millis() at which the valve must turn OFF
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

// Timed ON safety (SCADA-01). A command's "duration" (seconds) is enforced
// locally, so the valve turns OFF even if the server or network is down.
const unsigned long MAX_VALVE_DURATION_S = 14400;   // matches backend MAX_VALVE_DURATION_S
// Optional watchdog: force OFF any valve left ON longer than this, even without a
// duration. 0 disables it (default: an untimed ON stays ON until commanded OFF).
const unsigned long MAX_VALVE_ON_S = 0;

// Timers
unsigned long lastStatusPublish = 0;
unsigned long lastHeartbeat = 0;
unsigned long lastWiFiCheck = 0;
unsigned long lastConfigFetch = 0;

// Objects
spaceiot::NetClient wifiClient;   // WiFiClientSecure unless SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY
PubSubClient mqttClient(wifiClient);
Preferences preferences;

// ============================
// Setup
// ============================

void setup() {
  Serial.begin(115200);
  delay(1000);

  Serial.println("\n\n=================================");
  Serial.println("ESP32 Manifold Controller v1.0");
  Serial.println("MANIFOLD-27 System");
  Serial.println("=================================\n");

  // Initialize preferences
  preferences.begin("manifold", false);

  // Load WiFi credentials from preferences
  loadWiFiCredentials();

  // Load or generate Device ID
  loadDeviceID();

  // Initialize GPIO pins: the last map received from the server, else the defaults
  loadValvePins();
  initializeValves();

  // Connect to WiFi
  connectWiFi();

  // Fetch configuration from server
  fetchManifoldConfig();

  // Setup MQTT (broker certificate verified, M-09)
  spaceiot::secureClient(wifiClient);
  mqttClient.setServer(MQTT_SERVER.c_str(), MQTT_PORT);
  mqttClient.setCallback(mqttCallback);
  mqttClient.setKeepAlive(60);
  mqttClient.setSocketTimeout(30);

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

  // Maintain WiFi connection
  if (currentMillis - lastWiFiCheck >= WIFI_RECONNECT_INTERVAL) {
    lastWiFiCheck = currentMillis;
    if (WiFi.status() != WL_CONNECTED) {
      Serial.println("WiFi disconnected. Reconnecting...");
      connectWiFi();
    }
  }

  // Maintain MQTT connection
  if (!mqttClient.connected()) {
    connectMQTT();
  }
  mqttClient.loop();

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
  if (currentMillis - lastConfigFetch >= CONFIG_FETCH_INTERVAL) {
    lastConfigFetch = currentMillis;
    fetchManifoldConfig();
  }

  // Turn OFF valves whose timed ON has elapsed (runs even while offline)
  enforceValveDeadlines();

  // Apply a new pin map once no valve is running
  if (pinsPending && !anyValveEnergised()) {
    pinsPending = false;
    updateValvePins(pendingPins);
  }

  // Monitor valve health
  checkValveHealth();

  delay(10);  // Small delay to prevent watchdog issues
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

  int attempts = 0;
  while (!mqttClient.connected() && attempts < 5) {
    // client ID = username = DEVICE_ID, password = apiKey; last will marks the manifold offline.
    if (mqttClient.connect(DEVICE_ID.c_str(), DEVICE_ID.c_str(), DEVICE_API_KEY.c_str(),
                           onlineTopic.c_str(), 0, true, "false")) {
      Serial.println("✓ MQTT Connected");

      // Valve commands and valve MODE / ALARM_CONFIG changes
      String commandTopic = "manifolds/" + MANIFOLD_ID + "/command";
      String configTopic  = "manifolds/" + MANIFOLD_ID + "/config";
      mqttClient.subscribe(commandTopic.c_str());
      mqttClient.subscribe(configTopic.c_str());
      Serial.print("✓ Subscribed to: ");
      Serial.print(commandTopic);
      Serial.print(", ");
      Serial.println(configTopic);

      // Publish online status
      publishHeartbeat();
      publishStatus();

    } else {
      // rc 4/5 = bad credentials / not authorized: check DEVICE_ID, API key and the manifold link.
      Serial.print("✗ MQTT Connection failed, rc=");
      Serial.println(mqttClient.state());
      delay(2000);
      attempts++;
    }
  }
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
    v.timerSec = (unsigned long)sec > MAX_VALVE_DURATION_S ? MAX_VALVE_DURATION_S : (unsigned long)sec;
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
  unsigned long timestamp = doc["timestamp"] | 0;
  // Seconds to stay ON; 0/absent = no timer. Anything above the max is clamped.
  long durationRaw = doc["duration"] | 0;
  unsigned long durationSec = durationRaw > 0 ? (unsigned long)durationRaw : 0;
  if (durationSec > MAX_VALVE_DURATION_S) durationSec = MAX_VALVE_DURATION_S;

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

  // Execute command
  bool success = executeValveCommand(valveNumber, action, durationSec);

  // Publish acknowledgment
  String message = success ? "Command executed successfully" : "Command execution failed";
  publishAcknowledgment(commandId, valveNumber, action, success, message);

  // Publish updated status immediately
  publishStatus();
}

// ============================
// Valve Control Functions
// ============================

void initializeValves() {
  Serial.println("Initializing valves...");

  for (int i = 0; i < 4; i++) {
    valves[i].pin = VALVE_PINS[i];
    valves[i].status = OFF;
    valves[i].cycleCount = 0;
    valves[i].lastToggleTime = 0;
    valves[i].manualOverride = false;
    valves[i].autoOffArmed = false;
    valves[i].autoOffDeadline = 0;
    char key[16];
    snprintf(key, sizeof(key), "mode%d", i + 1);
    valves[i].autoMode = preferences.getBool(key, false);   // last MODE received (default MANUAL)
    valves[i].alarmEnabled = false;
    valves[i].alarmThresholdRule = false;
    valves[i].alarmMetricRuntime = false;
    strlcpy(valves[i].alarmOperator, "==", sizeof(valves[i].alarmOperator));
    valves[i].alarmThreshold = 0;
    valves[i].alarmTriggerOff = false;
    valves[i].alarmActive = false;
    snprintf(key, sizeof(key), "timer%d", i + 1);
    valves[i].timerSec = preferences.getULong(key, 0);

    spaceiot::beginOutput(valves[i].pin, HIGH);  // Relay is Active LOW, so HIGH = OFF

    Serial.print("  Valve ");
    Serial.print(i + 1);
    Serial.print(" → GPIO ");
    Serial.println(valves[i].pin);
  }
}

/** The last pin map received from the server, so a restart without network keeps the right wiring. */
void loadValvePins() {
  int saved[4];
  if (preferences.getBytesLength("valve_pins") != sizeof(saved)) return;
  preferences.getBytes("valve_pins", saved, sizeof(saved));
  if (spaceiot::validValvePins(saved)) memcpy(VALVE_PINS, saved, sizeof(saved));
}

/** A FAULT valve can still be energised, so only OFF counts as idle. */
bool anyValveEnergised() {
  for (int i = 0; i < 4; i++) if (valves[i].status != OFF) return true;
  return false;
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

void updateValvePins(const int pins[4]) {
  Serial.println("Updating valve GPIO pins...");

  // Turn off all valves first
  for (int i = 0; i < 4; i++) {
    digitalWrite(valves[i].pin, HIGH);
    valves[i].status = OFF;
    valves[i].autoOffArmed = false;
  }

  // Update pins
  for (int i = 0; i < 4; i++) {
    valves[i].pin = pins[i];
    VALVE_PINS[i] = pins[i];
    spaceiot::beginOutput(valves[i].pin, HIGH);  // OFF state

    Serial.print("  Valve ");
    Serial.print(i + 1);
    Serial.print(" → GPIO ");
    Serial.println(valves[i].pin);
  }

  // Save to preferences
  preferences.putBytes("valve_pins", VALVE_PINS, sizeof(VALVE_PINS));
}

bool executeValveCommand(int valveNumber, String action, unsigned long durationSec) {
  int index = valveNumber - 1;  // Convert to 0-based index

  Serial.print("Executing command: Valve ");
  Serial.print(valveNumber);
  Serial.print(" → ");
  Serial.println(action);

  if (action == "ON") {
    digitalWrite(valves[index].pin, LOW);  // Active LOW relay
    valves[index].status = ON;

    // Increment cycle count only when turning ON
    if (millis() - valves[index].lastToggleTime > 1000) {  // Debounce
      valves[index].cycleCount++;
    }
    valves[index].lastToggleTime = millis();

    // A new ON replaces any running timer; ON without a duration has none.
    valves[index].autoOffArmed = durationSec > 0;
    valves[index].autoOffDeadline = millis() + durationSec * 1000UL;

    Serial.println("✓ Valve turned ON");
    return true;

  } else if (action == "OFF") {
    digitalWrite(valves[index].pin, HIGH);  // Active LOW relay
    valves[index].status = OFF;
    valves[index].lastToggleTime = millis();
    valves[index].autoOffArmed = false;

    Serial.println("✓ Valve turned OFF");
    return true;

  } else {
    Serial.println("✗ Unknown action");
    return false;
  }
}

/** Turns OFF every valve whose timed ON (or the optional max-on watchdog) has expired. */
void enforceValveDeadlines() {
  unsigned long now = millis();
  bool changed = false;

  for (int i = 0; i < 4; i++) {
    if (valves[i].status != ON) continue;

    // Signed difference is rollover-safe across the 49-day millis() wrap.
    bool timerDue = valves[i].autoOffArmed && (long)(now - valves[i].autoOffDeadline) >= 0;
    bool watchdogDue = MAX_VALVE_ON_S > 0 && now - valves[i].lastToggleTime >= MAX_VALVE_ON_S * 1000UL;

    if (timerDue || watchdogDue) {
      digitalWrite(valves[i].pin, HIGH);  // Active LOW relay → OFF
      valves[i].status = OFF;
      valves[i].autoOffArmed = false;
      valves[i].lastToggleTime = now;
      changed = true;

      Serial.print(timerDue ? "⏱ Duration elapsed: Valve " : "⚠ Max-on watchdog: Valve ");
      Serial.print(i + 1);
      Serial.println(" turned OFF");
    }
  }

  if (changed && mqttClient.connected()) {
    publishStatus();  // reports the OFF so the backend's reportedStatus follows
  }
}

void checkValveHealth() {
  // Simple health check - you can add more sophisticated checks
  // For example, check if valve is stuck, measure current, etc.

  for (int i = 0; i < 4; i++) {
    // ALARM_CONFIG runtime threshold (seconds ON), evaluated locally so it works offline.
    Valve& v = valves[i];
    if (v.alarmEnabled && v.alarmThresholdRule && v.alarmMetricRuntime && v.status == ON) {
      float onSec = (millis() - v.lastToggleTime) / 1000.0f;
      const char* op = v.alarmOperator;
      bool hit = (!strcmp(op, ">") && onSec > v.alarmThreshold) || (!strcmp(op, ">=") && onSec >= v.alarmThreshold) ||
                 (!strcmp(op, "<") && onSec < v.alarmThreshold) || (!strcmp(op, "<=") && onSec <= v.alarmThreshold) ||
                 (!strcmp(op, "==") && (long)onSec == (long)v.alarmThreshold) || (!strcmp(op, "!=") && (long)onSec != (long)v.alarmThreshold);
      if (hit && !v.alarmActive) {
        v.alarmActive = true;
        Serial.printf("⚠ Alarm: Valve %d runtime %.0f s\n", i + 1, onSec);
        if (v.alarmTriggerOff) {
          digitalWrite(v.pin, HIGH);  // Active LOW relay → OFF
          v.status = OFF;
          v.autoOffArmed = false;
          v.lastToggleTime = millis();
        } else {
          v.status = FAULT;
        }
        publishStatus();
      }
    }
    if (v.status == OFF) v.alarmActive = false;

    // Check if valve has been ON for too long (> 24 hours)
    if (valves[i].status == ON) {
      unsigned long onDuration = millis() - valves[i].lastToggleTime;
      if (onDuration > 86400000) {  // 24 hours in milliseconds
        Serial.print("⚠ Warning: Valve ");
        Serial.print(i + 1);
        Serial.println(" has been ON for > 24 hours");
        // You could set fault status here if needed
        // valves[i].status = FAULT;
      }
    }
  }
}

// ============================
// Publishing Functions
// ============================

void publishStatus() {
  if (!mqttClient.connected()) return;

  StaticJsonDocument<1024> doc;
  doc["manifoldId"] = MANIFOLD_ID;
  doc["deviceId"] = DEVICE_ID;
  doc["timestamp"] = millis();

  JsonArray valvesArray = doc.createNestedArray("valves");

  for (int i = 0; i < 4; i++) {
    JsonObject valve = valvesArray.createNestedObject();
    valve["valveNumber"] = i + 1;
    valve["status"] = valves[i].status == ON ? "ON" : (valves[i].status == FAULT ? "FAULT" : "OFF");
    valve["cycleCount"] = valves[i].cycleCount;
    valve["pin"] = valves[i].pin;
    valve["mode"] = valves[i].autoMode ? "AUTO" : "MANUAL";
    valve["alarmActive"] = valves[i].alarmActive;
    valve["timerSec"] = valves[i].timerSec;
  }

  String jsonString;
  serializeJson(doc, jsonString);

  String topic = "manifolds/" + MANIFOLD_ID + "/status";
  mqttClient.publish(topic.c_str(), jsonString.c_str());

  Serial.print("📡 Published status to: ");
  Serial.println(topic);
}

void publishAcknowledgment(String commandId, int valveNumber, String action, bool success, String message) {
  if (!mqttClient.connected()) return;

  StaticJsonDocument<512> doc;
  doc["commandId"] = commandId;
  doc["manifoldId"] = MANIFOLD_ID;
  doc["deviceId"] = DEVICE_ID;
  doc["valveNumber"] = valveNumber;
  doc["action"] = action;
  doc["success"] = success;
  doc["message"] = message;
  doc["timestamp"] = millis();

  String jsonString;
  serializeJson(doc, jsonString);

  String topic = "manifolds/" + MANIFOLD_ID + "/ack";
  mqttClient.publish(topic.c_str(), jsonString.c_str());

  Serial.print("✓ Published ACK to: ");
  Serial.println(topic);
}

void publishHeartbeat() {
  if (!mqttClient.connected()) return;

  // The backend reads manifolds/{id}/online as the literal "true" / "false" (anything else is
  // treated as offline); the last will set in connectMQTT() publishes "false".
  String topic = "manifolds/" + MANIFOLD_ID + "/online";
  mqttClient.publish(topic.c_str(), "true", true);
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

  Serial.print("Fetching configuration from: ");
  Serial.println(url);

  http.begin(httpsClient, url);
  http.addHeader("X-Device-Id", DEVICE_ID);
  http.addHeader("X-API-Key", DEVICE_API_KEY);

  int httpCode = http.GET();

  if (httpCode == 200) {
    String payload = http.getString();
    Serial.println("✓ Configuration received");

    StaticJsonDocument<2048> doc;
    DeserializationError error = deserializeJson(doc, payload);

    if (!error) {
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

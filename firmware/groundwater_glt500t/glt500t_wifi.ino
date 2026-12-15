// GLT500T groundwater controller: ESP32 + Wi-Fi + MQTT over TLS (reference sketch).
//
// Publishes the same topics and telemetry keys the SpaceIoT backend reads
// (backend/src/services/groundMonitoringMqttService.ts, docs/ground-monitoring-broker-migration.md):
//   {prefix}/{siteId}                   telemetry JSON, every PUBLISH_INTERVAL_S (not retained)
//   {prefix}/{siteId}/status            "online" (retained, on connect) / "offline" (retained LWT)
//   {prefix}/{siteId}/calibration/cmd   WIRE=<m> | CORRECTION=<m> | GLT500T_CAL={json}  (subscribed)
//   {prefix}/{siteId}/calibration/ack   {"key","value","result","reason"?,"cal_count"}
//
// Hardware:
//   ADS1115 (I2C 0x48) A0  <- GLT500T yellow wire (0.5-2.5 V), green wire -> GND
//   Temperature (optional): TEMP_SOURCE_GPIO34 (ESP32 ADC1) or TEMP_SOURCE_ADS_A1
//
// Level maths: glt500t_calibration.h (factory or verified field profile kept in NVS), so the
// controller and the dashboard compute the same head. Water level below ground:
//   water_level_bgl_m = wire_length_m - (depth_m - correction_m)
//   wire_length_m  cable length from ground level down to the sensor                     (WIRE)
//   correction_m   correction subtracted from the measured water column                 (CORRECTION)
//   depth_m        water column above the sensor (head from the GLT500T)
// Identical to the 4G controller firmware v2.0.1, so Wi-Fi and 4G sites report the same BGL for
// the same wire, correction and probe reading on one dashboard.
// WIRE and CORRECTION are stored in NVS (Preferences namespace "gwctl") and survive reboots.
//
// Libraries: PubSubClient (Nick O'Leary), Adafruit ADS1X15 (2.x), ESP32 Arduino core 2.x / 3.x.
// Every REPLACE_WITH_* value below must be set before the sketch compiles (static_assert).

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <Wire.h>
#include <Adafruit_ADS1X15.h>
#include <Preferences.h>
#include "glt500t_calibration.h"

// ===================================== Configuration =====================================
#define WIFI_SSID          "REPLACE_WITH_WIFI_SSID"
#define WIFI_PASSWORD      "REPLACE_WITH_WIFI_PASSWORD"

#define MQTT_HOST          "REPLACE_WITH_MQTT_BROKER_HOST"   // e.g. <cluster>.s1.eu.hivemq.cloud
#define MQTT_PORT          8883                              // TLS only
#define MQTT_USERNAME      "REPLACE_WITH_MQTT_USERNAME"
#define MQTT_PASSWORD      "REPLACE_WITH_MQTT_PASSWORD"
#define TOPIC_PREFIX       "capuf/glt500t"                   // = backend GROUND_MQTT_TOPIC_PREFIX
#define SITE_ID            "REPLACE_WITH_SITE_ID"            // letters, digits, . _ - (max 64)

// Root CA that signed the broker's certificate (PEM). HiveMQ Cloud: the ISRG Root X1 certificate
// from https://letsencrypt.org/certificates/ . The connection is refused if it does not match.
static constexpr char MQTT_ROOT_CA[] = "REPLACE_WITH_BROKER_ROOT_CA_PEM";

#define FW_VERSION              "2.1.0-wifi"
#define PUBLISH_INTERVAL_S      60
#define SAMPLE_INTERVAL_MS      1000

// Temperature input. NONE publishes no temperature. For GPIO34 / ADS A1 set the two-point
// conversion from the temperature sensor's datasheet (volts -> deg C); the sketch refuses to
// compile with the placeholder zeros.
#define TEMP_SOURCE_NONE    0
#define TEMP_SOURCE_GPIO34  1
#define TEMP_SOURCE_ADS_A1  2
#define TEMP_SOURCE         TEMP_SOURCE_NONE
#define TEMP_V_LOW          0.0f   // volts at TEMP_C_LOW
#define TEMP_C_LOW          0.0f
#define TEMP_V_HIGH         0.0f   // volts at TEMP_C_HIGH
#define TEMP_C_HIGH         0.0f

// WIRE / CORRECTION limits: identical to the backend (GROUND_COMMANDS).
#define WIRE_MIN_M          0.1f
#define WIRE_MAX_M          1000.0f
#define CORRECTION_MIN_M    0.0f
#define CORRECTION_MAX_M    60.0f
#define DEFAULT_WIRE_M      glt500t::GLT500T_DEFAULT_CABLE_LENGTH_M
#define DEFAULT_CORRECTION_M 0.0f
// ==========================================================================================

constexpr bool hasPlaceholder(const char *s) {
  return *s == '\0' ? false
    : (s[0] == 'R' && s[1] == 'E' && s[2] == 'P' && s[3] == 'L' && s[4] == 'A' && s[5] == 'C' && s[6] == 'E') || hasPlaceholder(s + 1);
}
static_assert(!hasPlaceholder(WIFI_SSID), "set WIFI_SSID");
static_assert(!hasPlaceholder(WIFI_PASSWORD), "set WIFI_PASSWORD");
static_assert(!hasPlaceholder(MQTT_HOST), "set MQTT_HOST");
static_assert(!hasPlaceholder(MQTT_USERNAME), "set MQTT_USERNAME");
static_assert(!hasPlaceholder(MQTT_PASSWORD), "set MQTT_PASSWORD");
static_assert(!hasPlaceholder(SITE_ID), "set SITE_ID");
static_assert(!hasPlaceholder(MQTT_ROOT_CA), "set MQTT_ROOT_CA (broker root certificate, PEM)");
static_assert(MQTT_PORT == 8883, "TLS only: MQTT_PORT must be 8883");
static_assert(TEMP_SOURCE == TEMP_SOURCE_NONE || TEMP_V_HIGH > TEMP_V_LOW,
              "set TEMP_V_LOW/TEMP_C_LOW/TEMP_V_HIGH/TEMP_C_HIGH from the temperature sensor datasheet");

static const char *TOPIC_TELEMETRY = TOPIC_PREFIX "/" SITE_ID;
static const char *TOPIC_STATUS    = TOPIC_PREFIX "/" SITE_ID "/status";
static const char *TOPIC_CMD       = TOPIC_PREFIX "/" SITE_ID "/calibration/cmd";
static const char *TOPIC_ACK       = TOPIC_PREFIX "/" SITE_ID "/calibration/ack";

WiFiClientSecure tlsClient;
PubSubClient mqtt(tlsClient);
Adafruit_ADS1115 ads;
Preferences prefs;

glt500t::Calibration cal;
glt500t::RollingWindow window;

float wireLengthM = DEFAULT_WIRE_M;
float correctionM = DEFAULT_CORRECTION_M;
uint32_t calCount = 0;
uint32_t seq = 0;
bool adsReady = false;
float lastLevelV = NAN;
float lastTempV = NAN;
uint32_t lastSampleMs = 0;
uint32_t lastPublishMs = 0;
uint32_t lastMqttAttemptMs = 0;
uint32_t mqttBackoffMs = 2000;
char clientId[48];

// ---------------------------------------------------------------- NVS: WIRE / CORRECTION ----
void loadSettings() {
  prefs.begin("gwctl", true);
  float w = prefs.getFloat("wire", DEFAULT_WIRE_M);
  float c = prefs.getFloat("corr", DEFAULT_CORRECTION_M);
  calCount = prefs.getUInt("cal_count", 0);
  prefs.end();
  // A corrupted record falls back to the defaults instead of producing a wrong level.
  wireLengthM = (glt500t::isNum(w) && w >= WIRE_MIN_M && w <= WIRE_MAX_M) ? w : DEFAULT_WIRE_M;
  correctionM = (glt500t::isNum(c) && c >= CORRECTION_MIN_M && c <= CORRECTION_MAX_M) ? c : DEFAULT_CORRECTION_M;
}

bool saveSetting(const char *key, float value) {
  if (!prefs.begin("gwctl", false)) return false;
  bool ok = prefs.putFloat(key, value) == sizeof(float);
  if (ok) prefs.putUInt("cal_count", ++calCount);
  prefs.end();
  return ok;
}

// ---------------------------------------------------------------- Sensors -------------------
float readLevelVolts() {
  if (!adsReady) return NAN;
  return ads.computeVolts(ads.readADC_SingleEnded(0));
}

float readTempVolts() {
#if TEMP_SOURCE == TEMP_SOURCE_GPIO34
  return analogReadMilliVolts(34) / 1000.0f;
#elif TEMP_SOURCE == TEMP_SOURCE_ADS_A1
  return adsReady ? ads.computeVolts(ads.readADC_SingleEnded(1)) : NAN;
#else
  return NAN;
#endif
}

float tempFromVolts(float v) {
  if (!glt500t::isNum(v)) return NAN;
  return TEMP_C_LOW + (v - TEMP_V_LOW) * (TEMP_C_HIGH - TEMP_C_LOW) / (TEMP_V_HIGH - TEMP_V_LOW);
}

const char *faultName(uint16_t f) {
  using namespace glt500t;
  if (f & FAULT_SENSOR_DISCONNECTED) return "DISCONNECTED";
  if (f & FAULT_ADC_BELOW_LIMIT) return "ADC_LOW";
  if (f & FAULT_ADC_ABOVE_LIMIT) return "ADC_HIGH";
  if (f & FAULT_INVALID_CALIBRATION) return "CAL_INVALID";
  if (f & FAULT_ZERO_SPAN_REVERSED) return "CAL_REVERSED";
  if (f & FAULT_OUTPUT_UNSTABLE) return "UNSTABLE";
  if (f & FAULT_OUT_OF_RANGE_PRESSURE) return "OVER_RANGE";
  if (f & FAULT_HYDROSTATIC_CONTACT_LOSS) return "DRY";
  if (f & FAULT_BELOW_ZERO_UNVERIFIED) return "BELOW_ZERO";
  if (f & FAULT_NO_DATA) return "NO_DATA";
  return "FAULT";
}

// ---------------------------------------------------------------- MQTT ----------------------
void publishAck(const char *key, float value, bool ok, const char *reason) {
  char buf[200];
  if (ok) {
    snprintf(buf, sizeof buf, "{\"key\":\"%s\",\"value\":%.3f,\"result\":\"ok\",\"cal_count\":%lu}",
             key, value, (unsigned long)calCount);
  } else {
    snprintf(buf, sizeof buf, "{\"key\":\"%s\",\"value\":null,\"result\":\"rejected\",\"reason\":\"%s\",\"cal_count\":%lu}",
             key, reason, (unsigned long)calCount);
  }
  mqtt.publish(TOPIC_ACK, buf, false);
}

// Strict "<number>": digits with an optional fraction, nothing else (no exponent, no junk).
bool parseMetres(const char *s, float &out) {
  if (!s || !*s || strlen(s) > 16) return false;
  bool dot = false, digit = false;
  for (const char *p = s; *p; ++p) {
    if (*p >= '0' && *p <= '9') digit = true;
    else if (*p == '.' && !dot) dot = true;
    else return false;
  }
  if (!digit) return false;
  out = strtof(s, nullptr);
  return glt500t::isNum(out);
}

void onMessage(char *topic, byte *payload, unsigned int len) {
  if (strcmp(topic, TOPIC_CMD) != 0 || len == 0 || len > 512) return;
  char msg[513];
  memcpy(msg, payload, len);
  msg[len] = '\0';

  if (strncmp(msg, "GLT500T_CAL=", 12) == 0) {      // two-point calibration (header API)
    bool ok = glt500t::handleCommand(msg, cal);
    if (ok) { prefs.begin("gwctl", false); prefs.putUInt("cal_count", ++calCount); prefs.end(); }
    publishAck("GLT500T_CAL", 0, ok, ok ? "" : "invalid calibration");
    return;
  }

  const char *eq = strchr(msg, '=');
  if (!eq) return;
  String key = String(msg).substring(0, eq - msg);
  key.trim();
  key.toUpperCase();
  float v;
  if (key == "WIRE") {
    if (!parseMetres(eq + 1, v)) { publishAck("WIRE", 0, false, "not a number"); return; }
    if (v < WIRE_MIN_M || v > WIRE_MAX_M) { publishAck("WIRE", 0, false, "out of range 0.1-1000"); return; }
    if (!saveSetting("wire", v)) { publishAck("WIRE", 0, false, "nvs write failed"); return; }
    wireLengthM = v;
    publishAck("WIRE", v, true, "");
  } else if (key == "CORRECTION") {
    if (!parseMetres(eq + 1, v)) { publishAck("CORRECTION", 0, false, "not a number"); return; }
    if (v < CORRECTION_MIN_M || v > CORRECTION_MAX_M) { publishAck("CORRECTION", 0, false, "out of range 0-60"); return; }
    if (!saveSetting("corr", v)) { publishAck("CORRECTION", 0, false, "nvs write failed"); return; }
    correctionM = v;
    publishAck("CORRECTION", v, true, "");
  }
  // Anything else is ignored: the backend only ever sends WIRE / CORRECTION.
}

void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  static uint32_t lastTry = 0;
  if (lastTry && millis() - lastTry < 10000) return;
  lastTry = millis();
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

void ensureMqtt() {
  if (mqtt.connected() || WiFi.status() != WL_CONNECTED) return;
  if (millis() - lastMqttAttemptMs < mqttBackoffMs) return;
  lastMqttAttemptMs = millis();
  // LWT: the broker publishes a retained "offline" if this connection drops.
  if (mqtt.connect(clientId, MQTT_USERNAME, MQTT_PASSWORD, TOPIC_STATUS, 1, true, "offline", true)) {
    mqttBackoffMs = 2000;
    mqtt.publish(TOPIC_STATUS, "online", true);
    mqtt.subscribe(TOPIC_CMD, 1);
  } else {
    mqttBackoffMs = mqttBackoffMs >= 30000 ? 60000 : mqttBackoffMs * 2;   // 2 s .. 60 s
  }
}

// ---------------------------------------------------------------- Telemetry -----------------
void publishTelemetry() {
  uint32_t now = millis();
  glt500t::Reading r = glt500t::evaluate(lastLevelV, cal, window, true, now);

  char num[24];
  String json = "{";
  auto addNum = [&](const char *k, float v, int decimals) {
    if (!glt500t::isNum(v)) return;
    dtostrf(v, 0, decimals, num);
    json += "\""; json += k; json += "\":"; json += num; json += ",";
  };
  auto addStr = [&](const char *k, const char *v) {
    json += "\""; json += k; json += "\":\""; json += v; json += "\",";
  };
  if (r.valid) {
    addNum("water_level_bgl_m", wireLengthM - (r.headM - correctionM), 3);   // = firmware v2.0.1
    addNum("depth_m", r.headM, 3);
  }
  addNum("level_voltage_v", lastLevelV, 4);
#if TEMP_SOURCE != TEMP_SOURCE_NONE
  float tempC = tempFromVolts(lastTempV);
  addNum("temperature_c", tempC, 2);
  addNum("temperature_voltage_v", lastTempV, 4);
  addStr("temperature_status", glt500t::isNum(tempC) ? "OK" : "NO_DATA");
#endif
  addNum("wire_length_m", wireLengthM, 3);
  addNum("correction_m", correctionM, 3);
  json += "\"uptime_s\":"; json += String(now / 1000); json += ",";
  json += "\"cal_count\":"; json += String(calCount); json += ",";
  json += "\"seq\":"; json += String(++seq); json += ",";
  addStr("level_status", r.valid ? "OK" : faultName(r.faults));
  json += "\"fw\":\"" FW_VERSION "\"}";
  mqtt.publish(TOPIC_TELEMETRY, json.c_str(), false);
}

// ---------------------------------------------------------------- Arduino -------------------
void setup() {
  Serial.begin(115200);
  Wire.begin();
  adsReady = ads.begin(0x48);
  if (adsReady) ads.setGain(GAIN_ONE);              // +/-4.096 V: covers 0.5-2.5 V with headroom
  else Serial.println("ADS1115 not found: level reported as a fault");
#if TEMP_SOURCE == TEMP_SOURCE_GPIO34
  analogSetPinAttenuation(34, ADC_11db);
#endif

  glt500t::load(cal);                                // factory profile unless a valid field record
  loadSettings();

  uint8_t mac[6];
  WiFi.macAddress(mac);
  snprintf(clientId, sizeof clientId, "glt500t-%02x%02x%02x-%s", mac[3], mac[4], mac[5], SITE_ID);
  clientId[sizeof clientId - 1] = '\0';

  tlsClient.setCACert(MQTT_ROOT_CA);                 // certificate verified; never setInsecure()
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(1024);
  mqtt.setKeepAlive(60);
  mqtt.setCallback(onMessage);
  ensureWifi();
}

void loop() {
  ensureWifi();
  ensureMqtt();
  mqtt.loop();

  uint32_t now = millis();
  if (now - lastSampleMs >= SAMPLE_INTERVAL_MS) {
    lastSampleMs = now;
    lastLevelV = readLevelVolts();
    lastTempV = readTempVolts();
    if (glt500t::isNum(lastLevelV)) window.add(lastLevelV, now);
  }
  if (mqtt.connected() && (lastPublishMs == 0 || now - lastPublishMs >= PUBLISH_INTERVAL_S * 1000UL)) {
    lastPublishMs = now;
    publishTelemetry();
  }
}

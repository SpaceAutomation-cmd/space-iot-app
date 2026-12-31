// GLT500T groundwater controller: ESP32 + Wi-Fi + MQTT over TLS (reference sketch).
//
// Publishes the same topics and telemetry keys the SpaceIoT backend reads
// (backend/src/services/groundMonitoringMqttService.ts, docs/ground-monitoring-broker-migration.md):
//   {prefix}/{siteId}                   telemetry JSON, every PUBLISH_INTERVAL_S (not retained)
//   {prefix}/{siteId}/status            "online" (retained, on connect) / "offline" (retained LWT)
//   {prefix}/{siteId}/calibration/cmd   AIR_CAL[=<V>] | WIRE=<m> | CASING=<m> | CORRECTION=<+/-m> | {json}  (subscribed)
//   {prefix}/{siteId}/calibration/ack   {"key","value","result","reason"?,"cal_count"}
//
// Hardware:
//   ADS1115 (I2C 0x48) A0  <- GLT500T yellow wire (0.5-2.5 V), green wire -> GND
//   Temperature (optional): TEMP_SOURCE_GPIO34 (ESP32 ADC1) or TEMP_SOURCE_ADS_A1
//
// Level maths: glt500t_calibration.h, the same formula as the SCADA dashboard and the API:
//   water_depth_m     = max(0, ((level_voltage_v - air_zero_v) / 2.0) * 60)
//   water_level_bgl_m = (wire_length_m - casing_height_m) - water_depth_m + correction_m
//   air_zero_v       sensor output in open air                          (AIR_CAL, Step 1 in SCADA)
//   wire_length_m    wire from the top of the casing down to the probe   (WIRE)
//   casing_height_m  casing height above ground level                    (CASING)
//   correction_m     signed fine-tuning offset                           (CORRECTION)
// All four are stored in NVS (Preferences namespace "glt500t") and survive reboots. A level voltage
// outside 0.35-2.6 V (sensor unplugged / floating input) is reported as level_status under_range /
// over_range and no water level is published.
//
// Libraries: PubSubClient (Nick O'Leary), Adafruit ADS1X15 (2.x), ESP32 Arduino core 2.x / 3.x.
// Every REPLACE_WITH_* value below must be set before the sketch compiles (static_assert).

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <Wire.h>
#include <Adafruit_ADS1X15.h>
#include <Preferences.h>
#include <esp_system.h>
#include <esp_task_wdt.h>
#include "glt500t_calibration.h"

// ===================================== Configuration =====================================
// Real values go in glt500t_secrets.h next to this file (git-ignored, see README): each #define
// there overrides the placeholder below. Never commit a Wi-Fi password, broker password or site id.
#if __has_include("glt500t_secrets.h")
#include "glt500t_secrets.h"
#endif

#ifndef WIFI_SSID
#define WIFI_SSID          "REPLACE_WITH_WIFI_SSID"
#endif
#ifndef WIFI_PASSWORD
#define WIFI_PASSWORD      "REPLACE_WITH_WIFI_PASSWORD"
#endif

#ifndef MQTT_HOST
#define MQTT_HOST          "REPLACE_WITH_MQTT_BROKER_HOST"   // e.g. <cluster>.s1.eu.hivemq.cloud
#endif
#define MQTT_PORT          8883                              // TLS only
#ifndef MQTT_USERNAME
#define MQTT_USERNAME      "REPLACE_WITH_MQTT_USERNAME"
#endif
#ifndef MQTT_PASSWORD
#define MQTT_PASSWORD      "REPLACE_WITH_MQTT_PASSWORD"
#endif
#define TOPIC_PREFIX       "capuf/glt500t"                   // = backend GROUND_MQTT_TOPIC_PREFIX
#ifndef SITE_ID
#define SITE_ID            "REPLACE_WITH_SITE_ID"            // letters, digits, . _ - (max 64)
#endif

// Root CA that signed the broker's certificate (PEM). HiveMQ Cloud: the ISRG Root X1 certificate
// from https://letsencrypt.org/certificates/ . The connection is refused if it does not match.
// glt500t_secrets.h may #define MQTT_ROOT_CA as the PEM string literal instead.
#ifndef MQTT_ROOT_CA
static constexpr char MQTT_ROOT_CA[] = "REPLACE_WITH_BROKER_ROOT_CA_PEM";
#endif

#define FW_VERSION              "2.3.1-wifi"
#define PUBLISH_INTERVAL_S      60
#define SAMPLE_INTERVAL_MS      1000
// Task watchdog. Longest blocking call: mqtt.connect(), about 110 s at worst (DNS 31 s, TCP connect 30 s,
// TLS handshake TLS_HANDSHAKE_S, MQTT CONNACK 15 s).
#define WDT_TIMEOUT_S           150
#define TLS_HANDSHAKE_S         30     // the core's default of 120 s would outlast the watchdog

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

// Temperature input valid band (volts): outside it the sensor is disconnected / out of range.
#define TEMP_V_MIN_VALID    0.05f
#define TEMP_V_MAX_VALID    3.20f
// ==========================================================================================

constexpr bool hasPlaceholder(const char *s) {
  return *s == '\0' ? false
    : (s[0] == 'R' && s[1] == 'E' && s[2] == 'P' && s[3] == 'L' && s[4] == 'A' && s[5] == 'C' && s[6] == 'E') || hasPlaceholder(s + 1);
}
// Placeholder guards: every real build stops here until glt500t_secrets.h (or the values above) are set.
// Only the editor's IntelliSense (__INTELLISENSE__, never defined by the Arduino toolchain) skips them.
#ifndef __INTELLISENSE__
static_assert(!hasPlaceholder(WIFI_SSID), "set WIFI_SSID");
static_assert(!hasPlaceholder(WIFI_PASSWORD), "set WIFI_PASSWORD");
static_assert(!hasPlaceholder(MQTT_HOST), "set MQTT_HOST");
static_assert(!hasPlaceholder(MQTT_USERNAME), "set MQTT_USERNAME");
static_assert(!hasPlaceholder(MQTT_PASSWORD), "set MQTT_PASSWORD");
static_assert(!hasPlaceholder(SITE_ID), "set SITE_ID");
static_assert(!hasPlaceholder(MQTT_ROOT_CA), "set MQTT_ROOT_CA (broker root certificate, PEM)");
#endif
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

glt500t::Calibration cal;            // air zero, wire, casing, correction (NVS "glt500t")
glt500t::RollingWindow window;        // recent level voltages (AIR_CAL capture)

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

// ---------------------------------------------------------------- Watchdog ------------------
// Restarts the ESP32 when the loop task has not called feedWdt() for WDT_TIMEOUT_S (audit F-07; same as
// the 4G I/O controller). The stored calibration survives the restart (NVS).
void feedWdt() { esp_task_wdt_reset(); }

void beginWdt() {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  esp_task_wdt_config_t wdt = {};
  wdt.timeout_ms = WDT_TIMEOUT_S * 1000;
  wdt.trigger_panic = true;
  if (esp_task_wdt_reconfigure(&wdt) != ESP_OK) esp_task_wdt_init(&wdt);
#else
  esp_task_wdt_init(WDT_TIMEOUT_S, true);
#endif
  esp_task_wdt_add(NULL);
  if (esp_reset_reason() == ESP_RST_TASK_WDT) Serial.println("Restarted by the watchdog: the last run hung");
}

// ---------------------------------------------------------------- NVS -----------------------
// Calibration lives in glt500t_calibration.h (namespace "glt500t"); the change counter stays in "gwctl".
// A controller upgraded from the WIRE/CORRECTION-only sketch keeps its old wire and correction once.
// glt500t::load never wipes a stored value (CRC-sealed primary + backup, field-by-field reading of
// older records); defaults are written ONLY when NVS holds no calibration at all.
void loadSettings() {
  prefs.begin("gwctl", false);
  calCount = prefs.getUInt("cal_count", 0);
  float oldWire = prefs.getFloat("wire", NAN);
  float oldCorr = prefs.getFloat("corr", NAN);
  prefs.end();
  glt500t::LoadStatus st = glt500t::LOAD_BLANK;
  glt500t::load(cal, &st);
  if (st == glt500t::LOAD_BLANK) {                  // first-ever boot (or the old sketch's keys only)
    if (glt500t::validWire(oldWire)) cal.wireLengthM = oldWire;
    if (glt500t::validCorrection(oldCorr)) cal.correctionM = oldCorr;
    glt500t::save(cal);
  }
  Serial.printf("NVS calibration: %s\n", glt500t::loadStatusName(st));
}

void bumpCalCount() {
  if (!prefs.begin("gwctl", false)) return;
  prefs.putUInt("cal_count", ++calCount);
  prefs.end();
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

const char *temperatureStatus(float v) {
  if (!glt500t::isNum(v)) return "no_data";
  if (v < TEMP_V_MIN_VALID) return "under_range";
  if (v > TEMP_V_MAX_VALID) return "over_range";
  return "ok";
}

// ---------------------------------------------------------------- MQTT ----------------------
void publishAck(const char *key, float value, bool ok, const char *reason) {
  char buf[220], num[20];
  int decimals = strcmp(key, "AIR_CAL") == 0 ? 4 : strcmp(key, "DENSITY") == 0 ? 1 : 3;
  if (glt500t::isNum(value)) snprintf(num, sizeof num, "%.*f", decimals, value); else snprintf(num, sizeof num, "null");
  if (ok) {
    snprintf(buf, sizeof buf, "{\"key\":\"%s\",\"value\":%s,\"result\":\"ok\",\"cal_count\":%lu}",
             key, num, (unsigned long)calCount);
  } else {
    snprintf(buf, sizeof buf, "{\"key\":\"%s\",\"value\":null,\"result\":\"rejected\",\"reason\":\"%s\",\"cal_count\":%lu}",
             key, reason, (unsigned long)calCount);
  }
  mqtt.publish(TOPIC_ACK, buf, false);
}

// AIR_CAL[=V] / WIRE / CASING / CORRECTION / {json}: applied and stored by glt500t::applyCommand, then
// acknowledged so SCADA can confirm the controller holds the same calibration.
void onMessage(char *topic, byte *payload, unsigned int len) {
  if (strcmp(topic, TOPIC_CMD) != 0 || len == 0 || len > 512) return;
  char msg[513];
  memcpy(msg, payload, len);
  msg[len] = '\0';
  float liveV = window.mean();
  glt500t::CommandResult r = glt500t::applyCommand(msg, cal, liveV, glt500t::levelStatusFromVoltage(liveV));
  if (!r.handled) return;                           // not a calibration command: ignored
  if (r.ok) bumpCalCount();
  publishAck(r.key, r.value, r.ok, r.reason);
  if (r.ok) lastPublishMs = 0;                      // publish fresh telemetry with the new values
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
  bool ok = mqtt.connect(clientId, MQTT_USERNAME, MQTT_PASSWORD, TOPIC_STATUS, 1, true, "offline", true);
  feedWdt();                                        // the connect may have used most of the watchdog time
  if (ok) {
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
  glt500t::Reading r = glt500t::evaluate(lastLevelV, cal);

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
    addNum("water_level_bgl_m", r.bglM, 3);   // (wire - head) - casing + correction
  }
  addNum("depth_m", r.waterDepthM, 3);        // head: water above the probe (NaN on a fault: omitted)
  addNum("head_m", r.waterDepthM, 3);
  addNum("dtw_m", r.dtwM, 3);
  addNum("level_voltage_v", lastLevelV, 4);
#if TEMP_SOURCE != TEMP_SOURCE_NONE
  const char *tStatus = temperatureStatus(lastTempV);
  if (strcmp(tStatus, "ok") == 0) addNum("temperature_c", tempFromVolts(lastTempV), 2);
  addNum("temperature_voltage_v", lastTempV, 4);
  addStr("temperature_status", tStatus);
#endif
  addNum("air_zero_v", cal.airZeroV, 4);
  addNum("wire_length_m", cal.wireLengthM, 3);
  addNum("casing_height_m", cal.casingHeightM, 3);
  addNum("correction_m", cal.correctionM, 3);
  addNum("water_density_kg_m3", cal.waterDensityKgM3, 1);
  json += "\"uptime_s\":"; json += String(now / 1000); json += ",";
  json += "\"cal_count\":"; json += String(calCount); json += ",";
  json += "\"seq\":"; json += String(++seq); json += ",";
  addStr("level_status", glt500t::levelStatusName(r.status));
  addStr("field_status", glt500t::fieldStatusName(r.fieldStatus));
  json += "\"fw\":\"" FW_VERSION "\"}";
  mqtt.publish(TOPIC_TELEMETRY, json.c_str(), false);
}

// ---------------------------------------------------------------- Arduino -------------------
void setup() {
  Serial.begin(115200);
  beginWdt();
  Wire.begin();
  adsReady = ads.begin(0x48);
  if (adsReady) ads.setGain(GAIN_ONE);              // +/-4.096 V: covers 0.5-2.5 V with headroom
  else Serial.println("ADS1115 not found: level reported as a fault");
#if TEMP_SOURCE == TEMP_SOURCE_GPIO34
  analogSetPinAttenuation(34, ADC_11db);
#endif

  loadSettings();                                    // calibration from NVS (factory defaults if none)

  uint8_t mac[6];
  WiFi.macAddress(mac);
  snprintf(clientId, sizeof clientId, "glt500t-%02x%02x%02x-%s", mac[3], mac[4], mac[5], SITE_ID);
  clientId[sizeof clientId - 1] = '\0';

  tlsClient.setCACert(MQTT_ROOT_CA);                 // certificate verified; never setInsecure()
  tlsClient.setHandshakeTimeout(TLS_HANDSHAKE_S);
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(1024);
  mqtt.setKeepAlive(60);
  mqtt.setCallback(onMessage);
  ensureWifi();
}

void loop() {
  feedWdt();
  ensureWifi();
  ensureMqtt();
  mqtt.loop();
  feedWdt();

  uint32_t now = millis();
  if (now - lastSampleMs >= SAMPLE_INTERVAL_MS) {
    lastSampleMs = now;
    lastLevelV = readLevelVolts();
    lastTempV = readTempVolts();
    if (glt500t::levelStatusFromVoltage(lastLevelV) == glt500t::LEVEL_OK) window.add(lastLevelV);
    else window.clear();                            // a fault never feeds an AIR_CAL capture
  }
  if (mqtt.connected() && (lastPublishMs == 0 || now - lastPublishMs >= PUBLISH_INTERVAL_S * 1000UL)) {
    lastPublishMs = now;
    publishTelemetry();
  }
}

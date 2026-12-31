// GLT500T groundwater controller: ESP32 + Quectel EC200U-CN (4G LTE Cat 1) + GAMICOS GLT500T level sensor.
//
// MQTT over TLS (HiveMQ Cloud ready) through the modem's own MQTT stack (AT+QMT*). Speaks exactly the
// protocol of the SpaceIoT backend (backend/src/services/groundMonitoringMqttService.ts) and the SCADA
// Site Calibration tab:
//   <root>                    telemetry JSON every PUBLISH_INTERVAL_MS (QoS 0, not retained)
//   <root>/status             "online" (retained, QoS 1, on connect) / "offline" (retained Last Will)
//   <root>/calibration/cmd    AIR_CAL | AIR_CAL=START | AIR_CAL=<V> | WIRE=<m> | CASING=<m> | CORRECTION=<+/-m>
//                             | DENSITY=<kg/m3> | {json}   (subscribed, QoS 1)
//   <root>/calibration/ack    {"key","value","result":"applied"|"rejected","reason"?,"cal_count"}
//
// Level maths: glt500t_calibration.h (identical copy of ../glt500t_calibration.h; a backend test fails
// if the two differ). Same formula as the SCADA dashboard and the API:
//   head_m (depth_m)  = ((level_voltage_v - air_zero_v) / 2.0) * 60 * (1000 / water_density_kg_m3)
//   dtw_m             = wire_length_m - head_m
//   water_level_bgl_m = dtw_m - casing_height_m + correction_m
// The level is the trimmed mean of a 64-sample ring (lowest and highest 1/8 dropped); noise_mv is its
// standard deviation. A level voltage outside 0.35-2.6 V (sensor unplugged, floating input) is
// under_range / over_range, 5 failed ADS1115 reads in a row are adc_error: no water level from either.
// field_status names the banner the SCADA shows (ok, not_submerged, below_air_zero, ...).
//
// AIR_CAL=START runs the 30-second Air Calibration without blocking: the first 2 s are ignored, the
// next 28 s of samples are averaged; the result is stored only with >= 150 samples, an average within
// 0.70-0.88 V and 1-second averages within 3 mV. The ACK comes at the end ("applied" with the new air
// zero, or "rejected" with sensor_fault / insufficient_samples / out_of_air_window / not_steady / busy).
//
// Arduino IDE: open this file, set the configuration block below, select "ESP32 Dev Module", Upload.
// Libraries: Adafruit ADS1X15 (2.x, Library Manager). Wire and Preferences come with the ESP32 core
// (Arduino-ESP32 2.x or 3.x). The sketch does not compile until every YOUR_* / replace-with-* value is set.

#include <Arduino.h>
#include <Wire.h>
#include <Preferences.h>
#include <Adafruit_ADS1X15.h>
#include <esp_system.h>
#include <esp_task_wdt.h>
#include "glt500t_calibration.h"

// ===================================== Configuration =====================================
// Real values go in glt500t_secrets.h next to this file (git-ignored, see README), or replace the
// placeholders below on your own machine only. Never commit an APN password, broker password or site id.
#if __has_include("glt500t_secrets.h")
#include "glt500t_secrets.h"
#endif

// Cellular
#ifndef CELL_APN
#define CELL_APN            "YOUR_SIM_APN"          // e.g. jionet, airtelgprs.com, www
#endif
#ifndef CELL_APN_USER
#define CELL_APN_USER       ""                      // usually empty
#endif
#ifndef CELL_APN_PASS
#define CELL_APN_PASS       ""
#endif

// MQTT broker (HiveMQ Cloud: Clusters > Manage > Overview / Access Management)
#ifndef MQTT_HOST
#define MQTT_HOST           "YOUR_HIVEMQ_CLUSTER_HOST"   // e.g. <cluster-id>.s1.eu.hivemq.cloud
#endif
#define MQTT_PORT           8883                          // TLS only
#ifndef MQTT_USER
#define MQTT_USER           "YOUR_HIVEMQ_USERNAME"
#endif
#ifndef MQTT_PASS
#define MQTT_PASS           "YOUR_HIVEMQ_PASSWORD"
#endif
// Topic root = backend GROUND_MQTT_TOPIC_PREFIX + "/" + site id (letters, digits, . _ -).
#ifndef MQTT_TOPIC_ROOT
#define MQTT_TOPIC_ROOT     "capuf/glt500t/replace-with-unique-site-id"
#endif

// TLS server verification (audit M-08). Default 1: the root CA (below, or MQTT_ROOT_CA from
// glt500t_secrets.h for another broker) is uploaded to the modem (UFS) and seclevel=1 is used.
// Development override only: encrypted but the broker certificate is NOT checked (seclevel 0) needs
// BOTH lines in glt500t_secrets.h, so it can never be switched off by accident:
//   #define MQTT_TLS_VERIFY_SERVER        0
//   #define MQTT_TLS_INSECURE_DEV_ONLY    1
#ifndef MQTT_TLS_VERIFY_SERVER
#define MQTT_TLS_VERIFY_SERVER  1
#endif
#ifndef MQTT_TLS_INSECURE_DEV_ONLY
#define MQTT_TLS_INSECURE_DEV_ONLY  0
#endif
#if MQTT_TLS_VERIFY_SERVER == 0 && MQTT_TLS_INSECURE_DEV_ONLY != 1
#error "MQTT_TLS_VERIFY_SERVER 0 (broker certificate not verified) also needs #define MQTT_TLS_INSECURE_DEV_ONLY 1 - development only"
#endif
#if MQTT_TLS_VERIFY_SERVER == 0
#warning "MQTT_TLS_VERIFY_SERVER 0: the MQTT broker certificate is NOT verified. Development builds only."
#endif
// Default root CA: ISRG Root X1 (Let's Encrypt), which HiveMQ Cloud (*.s1.eu.hivemq.cloud:8883) chains to.
// Public certificate, not a secret: https://letsencrypt.org/certs/isrgrootx1.pem, valid to 2035-06-04,
// SHA-256 96:BC:EC:06:26:49:76:F3:74:60:77:9A:CF:28:C5:A7:CF:E8:A3:C0:AA:E1:1A:8F:FC:EE:05:C0:BD:DF:08:C6.
#ifndef MQTT_ROOT_CA
#define MQTT_ROOT_CA \
  "-----BEGIN CERTIFICATE-----\n" \
  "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\n" \
  "-----END CERTIFICATE-----\n"
#endif
static const char MQTT_ROOT_CA_PEM[] = MQTT_ROOT_CA;

#define PUBLISH_INTERVAL_MS 5000UL
#define LEVEL_SAMPLE_MS     20UL        // ADS1115 level sample every 20 ms (64-sample ring = 1.28 s)
#define TEMP_SAMPLE_MS      50UL        // temperature sample every 50 ms (32-sample blocks)
#define FW_VERSION          "2.3.1-4g"
#define WDT_TIMEOUT_S       150         // task watchdog, fed in loop() and inside every modem wait

// EC200U-CN on Serial2
#define MODEM_RX_PIN        16          // ESP32 RX2  <- EC200U TXD
#define MODEM_TX_PIN        17          // ESP32 TX2  -> EC200U RXD
#define MODEM_BAUD          115200
#define MODEM_PWR_PIN       -1          // GPIO driving PWRKEY (through a transistor); -1 = not wired
#define MODEM_PWRKEY_ACTIVE_HIGH 1      // 1: HIGH presses the key (NPN driver), 0: LOW presses it

// Sensors
#define I2C_SDA_PIN         21
#define I2C_SCL_PIN         22
#define I2C_TIMEOUT_MS      50          // Wire.setTimeOut: a hung bus never stalls the loop
#define ADS_I2C_ADDR        0x48        // ADS1115, GAIN_ONE (+/-4.096 V), level on A0
#define ADC_FAIL_LIMIT      5           // consecutive failed reads before level_status = adc_error
#define USE_ADS_FOR_TEMP    0           // 0: temperature voltage on ESP32 GPIO25, 1: on ADS1115 A1
#define TEMP_GPIO_PIN       25

// Temperature: 0.5-2.5 V = 0-60 deg C, i.e. (V - 0.5) x 30. 32-sample block average, then EMA.
#define TEMP_V_LOW          0.5f
#define TEMP_C_LOW          0.0f
#define TEMP_V_HIGH         2.5f
#define TEMP_C_HIGH         60.0f
#define TEMP_AVG_SAMPLES    32
#define TEMP_EMA_ALPHA      0.15f
#define TEMP_V_MIN_VALID    0.05f       // below: disconnected / under_range
#define TEMP_V_MAX_VALID    3.20f       // above: over_range

// First-boot wire length when NVS holds no calibration yet (SCADA Step 2 overwrites it).
#define DEFAULT_WIRE_LENGTH_M 30.0f

#define LOG_AT              0           // 1: echo AT traffic on Serial (the MQTT password is masked)
// ==========================================================================================

constexpr bool startsWith(const char* s, const char* p) { return *p == '\0' ? true : (*s == *p && startsWith(s + 1, p + 1)); }
constexpr bool contains(const char* s, const char* p) { return *s == '\0' ? false : (startsWith(s, p) || contains(s + 1, p)); }
constexpr bool hasChar(const char* s, char c) { return *s == '\0' ? false : (*s == c || hasChar(s + 1, c)); }
constexpr bool placeholder(const char* s) { return contains(s, "YOUR_") || contains(s, "replace-with"); }
constexpr bool quotable(const char* s) { return !hasChar(s, '"') && !hasChar(s, '\\') && !hasChar(s, '\r') && !hasChar(s, '\n'); }

static_assert(!placeholder(CELL_APN), "set CELL_APN");
static_assert(!placeholder(MQTT_HOST), "set MQTT_HOST");
static_assert(!placeholder(MQTT_USER), "set MQTT_USER");
static_assert(!placeholder(MQTT_PASS), "set MQTT_PASS");
static_assert(!placeholder(MQTT_TOPIC_ROOT), "set MQTT_TOPIC_ROOT (capuf/glt500t/<site-id>)");
static_assert(quotable(CELL_APN) && quotable(CELL_APN_USER) && quotable(CELL_APN_PASS) && quotable(MQTT_HOST) &&
              quotable(MQTT_USER) && quotable(MQTT_PASS), "settings may not contain \" \\ or line breaks");
static_assert(!hasChar(MQTT_TOPIC_ROOT, '+') && !hasChar(MQTT_TOPIC_ROOT, '#') && !hasChar(MQTT_TOPIC_ROOT, ' ') &&
              quotable(MQTT_TOPIC_ROOT), "MQTT_TOPIC_ROOT: no wildcards, spaces or quotes");
static_assert(MQTT_PORT == 8883, "TLS only: MQTT_PORT must be 8883");
static_assert(PUBLISH_INTERVAL_MS >= 1000UL, "PUBLISH_INTERVAL_MS must be at least 1000");
static_assert(MQTT_TLS_VERIFY_SERVER == 0 || MQTT_TLS_VERIFY_SERVER == 1, "MQTT_TLS_VERIFY_SERVER must be 0 or 1");
static_assert(MQTT_TLS_VERIFY_SERVER == 0 || (sizeof(MQTT_ROOT_CA) > 100 && startsWith(MQTT_ROOT_CA, "-----BEGIN CERTIFICATE-----") &&
              (startsWith(MQTT_ROOT_CA + sizeof(MQTT_ROOT_CA) - 27, "-----END CERTIFICATE-----\n") ||
               startsWith(MQTT_ROOT_CA + sizeof(MQTT_ROOT_CA) - 26, "-----END CERTIFICATE-----"))), "MQTT_TLS_VERIFY_SERVER=1 needs a PEM root CA in MQTT_ROOT_CA");
static_assert(TEMP_V_HIGH > TEMP_V_LOW, "TEMP_V_HIGH must be above TEMP_V_LOW");

static const char TOPIC_TELEMETRY[] = MQTT_TOPIC_ROOT;
static const char TOPIC_STATUS[]    = MQTT_TOPIC_ROOT "/status";
static const char TOPIC_CMD[]       = MQTT_TOPIC_ROOT "/calibration/cmd";
static const char TOPIC_ACK[]       = MQTT_TOPIC_ROOT "/calibration/ack";

static const uint8_t MQTT_IDX = 1;      // QMT client index
static const uint8_t SSL_CTX  = 2;      // SSL context id
static const uint8_t PDP_CID  = 1;      // PDP context id
static const char CA_FILE[] = "UFS:glt500t_ca.pem";

HardwareSerial& modem = Serial2;
Adafruit_ADS1115 ads;
glt500t::Calibration cal;               // air zero, wire, casing, correction, density (NVS "glt500t")
glt500t::RollingWindow window;          // recent in-range level voltages (bare AIR_CAL)
glt500t::SampleRing ring;               // last 64 in-range level samples: trimmed mean + noise
glt500t::AirCalRoutine airCal;          // AIR_CAL=START

// ---------------------------------------------------------------- State ---------------------
bool adsReady = false;
uint32_t adsRetryAt = 0;
uint8_t adsFailures = 0;                // consecutive failed level reads
bool adcError = false;                  // ADC_FAIL_LIMIT reached: level_status adc_error
float lastLevelV = NAN;                 // trimmed mean of the ring (or the faulty raw voltage)
const char* lastLevelStatus = "no_data";
float lastTempV = NAN;                  // EMA of the 32-sample block averages
float tempSum = 0;
uint8_t tempN = 0;
uint32_t lastTempSampleMs = 0;

uint32_t calCount = 0;
uint32_t seq = 0;
int signalCsq = 99;
uint64_t uptimeMs = 0;
uint32_t uptimeLast = 0;

bool modemReady = false;
bool caUploaded = false;
bool mqttUp = false;
uint8_t publishFailures = 0;
uint8_t linkFailures = 0;
uint32_t linkRetryAt = 0;
uint32_t linkBackoffMs = 5000;
uint16_t msgId = 0;
char clientId[40] = "glt500t";

uint32_t lastSampleMs = 0;
void serviceSensors();                  // samples due now (also called while waiting on the modem)
uint32_t nextPublishAt = 0;
uint32_t lastCsqMs = 0;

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

// ---------------------------------------------------------------- Modem I/O -----------------
static char line[800];                  // one modem line (a +QMTRECV carries up to 512 payload bytes)
static size_t lineLen = 0;
static bool lineOverflow = false;
static char cmdBuf[400];

struct InboxMsg { char payload[513]; };
static InboxMsg inbox[4];
static uint8_t inboxHead = 0, inboxCount = 0;

enum AtResult { AT_OK, AT_ERROR, AT_TIMEOUT };

void logLine(const char* dir, const char* s) {
#if LOG_AT
  if (strncmp(s, "AT+QMTCONN=", 11) == 0) { Serial.printf("%s AT+QMTCONN=<masked>\n", dir); return; }
  Serial.printf("%s %s\n", dir, s);
#else
  (void)dir; (void)s;
#endif
}

void modemWrite(const char* s) {
  logLine(">>", s);
  modem.write((const uint8_t*)s, strlen(s));
  modem.write((const uint8_t*)"\r", 1);
}

// Integer field `index` (0-based) after the ':' of a response line, e.g. "+QMTCONN: 1,0,0".
bool fieldInt(const char* s, uint8_t index, long* out) {
  const char* p = strchr(s, ':');
  if (!p) return false;
  ++p;
  for (uint8_t i = 0; i < index; ++i) {
    p = strchr(p, ',');
    if (!p) return false;
    ++p;
  }
  while (*p == ' ' || *p == '"') ++p;
  char* end = nullptr;
  long v = strtol(p, &end, 10);
  if (end == p) return false;
  *out = v;
  return true;
}

bool prefixed(const char* s, const char* p) { return strncmp(s, p, strlen(p)) == 0; }

// +QMTRECV: <idx>,<msgid>,"<topic>",<len>,"<payload>"  (recv/mode 0,1). The payload is copied to the
// inbox and handled later from loop(), never inside an AT exchange.
void onRecv(char* s) {
  char* t = strchr(s, '"');
  if (!t) return;
  char* tEnd = strchr(t + 1, '"');
  if (!tEnd || tEnd[1] != ',') return;
  *tEnd = 0;
  char* p = tEnd + 2;
  size_t declared = 0;
  bool hasLen = false;
  if (*p >= '0' && *p <= '9') {
    while (*p >= '0' && *p <= '9') declared = declared * 10 + (size_t)(*p++ - '0');
    if (*p != ',') return;
    ++p;
    hasLen = true;
  }
  if (*p != '"') return;
  ++p;
  size_t n = strlen(p);
  if (n == 0 || p[n - 1] != '"') return;        // cut line
  --n;
  if ((hasLen && declared != n) || n > 512) return;   // a payload with CR/LF arrives split: dropped
  if (strcmp(t + 1, TOPIC_CMD) != 0) return;
  if (inboxCount == sizeof inbox / sizeof inbox[0]) return;   // full: the command is lost, SCADA shows "no ACK"
  InboxMsg& m = inbox[(inboxHead + inboxCount) % (sizeof inbox / sizeof inbox[0])];
  memcpy(m.payload, p, n);
  m.payload[n] = 0;
  ++inboxCount;
}

// URCs that can arrive at any time. Returns true when the line was one of them.
bool handleUrc(char* s) {
  if (prefixed(s, "+QMTRECV:")) { onRecv(s); return true; }
  if (prefixed(s, "+QMTSTAT:")) {                // the broker or the network closed the session
    long code = 0;
    fieldInt(s, 1, &code);
    Serial.printf("MQTT closed (+QMTSTAT %ld): reconnecting\n", code);
    mqttUp = false;
    return true;
  }
  if (prefixed(s, "+QMTPING:")) {
    long r = 0;
    if (fieldInt(s, 1, &r) && r != 0) mqttUp = false;
    return true;
  }
  if (prefixed(s, "+QIURC: \"pdpdeact\"")) { mqttUp = false; return true; }
  return false;
}

// Reads what the modem has sent; returns true with `line` set when a complete non-empty line arrived.
bool pollLine() {
  while (modem.available() > 0) {
    int c = modem.read();
    if (c < 0) break;
    if (c == '\r') continue;
    if (c == '\n') {
      bool over = lineOverflow;
      line[lineLen] = 0;
      lineLen = 0;
      lineOverflow = false;
      if (over || line[0] == 0) continue;
      logLine("<<", line);
      return true;
    }
    if (lineLen < sizeof line - 1) line[lineLen++] = (char)c;
    else lineOverflow = true;
  }
  return false;
}

// Handles URCs that arrived between commands.
void drainModem() {
  while (pollLine()) handleUrc(line);
}

bool isFinalError(const char* s) { return strcmp(s, "ERROR") == 0 || prefixed(s, "+CME ERROR") || prefixed(s, "+CMS ERROR"); }

// Waits for a line starting with `prefix` (copied to `out`). ERROR lines abort.
bool waitFor(const char* prefix, uint32_t timeoutMs, char* out = nullptr, size_t cap = 0) {
  uint32_t start = millis();
  while ((uint32_t)(millis() - start) < timeoutMs) {
    feedWdt();
    if (!pollLine()) { serviceSensors(); delay(2); continue; }
    if (handleUrc(line)) continue;
    if (prefixed(line, prefix)) {
      if (out && cap) { strncpy(out, line, cap - 1); out[cap - 1] = 0; }
      return true;
    }
    if (isFinalError(line)) return false;
  }
  return false;
}

// Sends a command and waits for OK / ERROR. With `want`, the first line starting with it is copied to `out`.
AtResult at(const char* cmd, uint32_t timeoutMs, const char* want = nullptr, char* out = nullptr, size_t cap = 0) {
  drainModem();
  modemWrite(cmd);
  if (out && cap) out[0] = 0;
  uint32_t start = millis();
  while ((uint32_t)(millis() - start) < timeoutMs) {
    feedWdt();
    if (!pollLine()) { serviceSensors(); delay(2); continue; }
    if (handleUrc(line)) continue;
    if (strcmp(line, "OK") == 0) return AT_OK;
    if (isFinalError(line)) return AT_ERROR;
    if (want && out && cap && !out[0] && prefixed(line, want)) { strncpy(out, line, cap - 1); out[cap - 1] = 0; }
  }
  return AT_TIMEOUT;
}

AtResult atf(uint32_t timeoutMs, const char* fmt, ...) __attribute__((format(printf, 2, 3)));
AtResult atf(uint32_t timeoutMs, const char* fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(cmdBuf, sizeof cmdBuf, fmt, ap);
  va_end(ap);
  return at(cmdBuf, timeoutMs);
}

// Waits for the '>' data prompt (it has no line ending). Read one byte at a time so the prompt is
// never swallowed into a line; complete lines on the way (URCs, ERROR) are handled as usual.
bool waitPrompt(uint32_t timeoutMs) {
  uint32_t start = millis();
  while ((uint32_t)(millis() - start) < timeoutMs) {
    feedWdt();
    if (modem.available() <= 0) { serviceSensors(); delay(1); continue; }
    int c = modem.read();
    if (c == '>' && lineLen == 0) return true;
    if (c == '\r' || c < 0) continue;
    if (c != '\n') {
      if (lineLen < sizeof line - 1) line[lineLen++] = (char)c;
      else lineOverflow = true;
      continue;
    }
    bool over = lineOverflow;
    line[lineLen] = 0;
    lineLen = 0;
    lineOverflow = false;
    if (over || line[0] == 0) continue;
    logLine("<<", line);
    if (handleUrc(line)) continue;
    if (isFinalError(line)) return false;
  }
  return false;
}

// ---------------------------------------------------------------- Modem bring-up ------------
void pressPowerKey() {
#if MODEM_PWR_PIN >= 0
  pinMode(MODEM_PWR_PIN, OUTPUT);
  digitalWrite(MODEM_PWR_PIN, MODEM_PWRKEY_ACTIVE_HIGH ? HIGH : LOW);
  delay(700);                                     // EC200U: PWRKEY >= 500 ms
  digitalWrite(MODEM_PWR_PIN, MODEM_PWRKEY_ACTIVE_HIGH ? LOW : HIGH);
#endif
}

bool modemResponds(uint8_t tries) {
  for (uint8_t i = 0; i < tries; ++i) {
    if (at("AT", 600) == AT_OK) return true;
  }
  return false;
}

bool modemInit() {
  if (!modemResponds(5)) {
#if MODEM_PWR_PIN >= 0
    Serial.println("Modem silent: pressing PWRKEY");
    pressPowerKey();
    uint32_t start = millis();
    bool up = false;
    while (!up && (uint32_t)(millis() - start) < 15000) up = modemResponds(1);
    if (!up) return false;
#else
    Serial.println("Modem does not answer AT (check power, RX/TX pins and baud rate)");
    return false;
#endif
  }
  at("ATE0", 2000);                               // no echo: the password is never sent back
  at("AT+CMEE=2", 2000);                          // verbose +CME ERROR text
  // Client id: glt500t-<IMEI> (unique per modem), else glt500t-<ESP32 MAC>.
  char resp[64];
  at("AT+GSN", 2000, "", resp, sizeof resp);
  size_t n = 0;
  while (resp[n] >= '0' && resp[n] <= '9' && n < 15) ++n;
  if (n == 15 && resp[n] == 0) snprintf(clientId, sizeof clientId, "glt500t-%s", resp);
  else {
    uint64_t mac = ESP.getEfuseMac();
    snprintf(clientId, sizeof clientId, "glt500t-%04lx%08lx", (unsigned long)((mac >> 32) & 0xFFFF), (unsigned long)(mac & 0xFFFFFFFF));
  }
  modemReady = true;
  return true;
}

void readCsq() {
  char resp[48];
  long rssi = 99;
  if (at("AT+CSQ", 2000, "+CSQ:", resp, sizeof resp) == AT_OK && fieldInt(resp, 0, &rssi)) signalCsq = (int)rssi;
  lastCsqMs = millis();
}

bool networkUp() {
  char resp[96];
  uint32_t start = millis();
  bool sim = false;
  while (!sim && (uint32_t)(millis() - start) < 20000) {
    sim = at("AT+CPIN?", 5000, "+CPIN:", resp, sizeof resp) == AT_OK && strstr(resp, "READY");
    if (!sim) delay(1000);
  }
  if (!sim) { Serial.println("SIM not ready (+CPIN)"); return false; }

  start = millis();
  bool reg = false;
  while (!reg && (uint32_t)(millis() - start) < 90000) {
    long stat = 0;
    reg = at("AT+CEREG?", 3000, "+CEREG:", resp, sizeof resp) == AT_OK && fieldInt(resp, 1, &stat) && (stat == 1 || stat == 5);
    if (!reg) delay(2000);
  }
  if (!reg) { Serial.println("Not registered on LTE (+CEREG)"); return false; }
  readCsq();

  if (at("AT+QIACT?", 5000, "+QIACT: 1,1", resp, sizeof resp) == AT_OK && resp[0]) return true;
  atf(5000, "AT+QICSGP=%u,1,\"%s\",\"%s\",\"%s\",%u", PDP_CID, CELL_APN, CELL_APN_USER, CELL_APN_PASS,
      CELL_APN_USER[0] ? 3 : 0);
  if (atf(150000, "AT+QIACT=%u", PDP_CID) != AT_OK) { Serial.println("PDP context activation failed (AT+QIACT)"); return false; }
  return true;
}

bool uploadCaOnce() {
  if (caUploaded) return true;
  size_t len = strlen(MQTT_ROOT_CA_PEM);
  atf(5000, "AT+QFDEL=\"%s\"", CA_FILE);           // ERROR when absent: fine
  drainModem();
  snprintf(cmdBuf, sizeof cmdBuf, "AT+QFUPL=\"%s\",%u,100", CA_FILE, (unsigned)len);
  modemWrite(cmdBuf);
  if (!waitFor("CONNECT", 10000)) return false;
  modem.write((const uint8_t*)MQTT_ROOT_CA_PEM, len);
  if (!waitFor("+QFUPL:", 20000)) return false;
  caUploaded = waitFor("OK", 5000);
  return caUploaded;
}

bool configureTls() {
  if (atf(5000, "AT+QMTCFG=\"ssl\",%u,1,%u", MQTT_IDX, SSL_CTX) != AT_OK) return false;
  if (atf(5000, "AT+QSSLCFG=\"sslversion\",%u,3", SSL_CTX) != AT_OK) return false;      // 3 = TLS 1.2 only (audit F-08)
  if (atf(5000, "AT+QSSLCFG=\"ciphersuite\",%u,0xFFFF", SSL_CTX) != AT_OK) return false;
#if MQTT_TLS_VERIFY_SERVER
  if (!uploadCaOnce()) { Serial.println("Root CA upload failed"); return false; }
  if (atf(5000, "AT+QSSLCFG=\"cacert\",%u,\"%s\"", SSL_CTX, CA_FILE) != AT_OK) return false;
  if (atf(5000, "AT+QSSLCFG=\"seclevel\",%u,1", SSL_CTX) != AT_OK) return false;        // verify the broker
  atf(5000, "AT+QSSLCFG=\"ignorelocaltime\",%u,1", SSL_CTX);                            // modem clock may be unset
#else
  // seclevel 0: encrypted, but the broker certificate is not verified. Production: MQTT_TLS_VERIFY_SERVER 1.
  if (atf(5000, "AT+QSSLCFG=\"seclevel\",%u,0", SSL_CTX) != AT_OK) return false;
#endif
  atf(5000, "AT+QSSLCFG=\"sni\",%u,1", SSL_CTX);  // HiveMQ Cloud needs SNI
  return true;
}

bool mqttPublish(const char* topic, const char* payload, uint8_t qos, bool retain);

bool mqttConnect() {
  mqttUp = false;
  atf(3000, "AT+QMTDISC=%u", MQTT_IDX);            // a stale session from before a reset (ERROR if none)
  atf(3000, "AT+QMTCLOSE=%u", MQTT_IDX);
  if (atf(5000, "AT+QMTCFG=\"version\",%u,4", MQTT_IDX) != AT_OK ||             // MQTT 3.1.1
      atf(5000, "AT+QMTCFG=\"pdpcid\",%u,%u", MQTT_IDX, PDP_CID) != AT_OK ||
      atf(5000, "AT+QMTCFG=\"recv/mode\",%u,0,1", MQTT_IDX) != AT_OK ||       // payload + length in +QMTRECV
      atf(5000, "AT+QMTCFG=\"keepalive\",%u,60", MQTT_IDX) != AT_OK ||
      atf(5000, "AT+QMTCFG=\"session\",%u,1", MQTT_IDX) != AT_OK) {            // clean session: no command replay
    Serial.println("AT+QMTCFG failed");
    return false;
  }
  if (!configureTls()) { Serial.println("TLS configuration failed (AT+QSSLCFG)"); return false; }
  // Last Will: the broker publishes a retained "offline" when this connection drops.
  if (atf(5000, "AT+QMTCFG=\"will\",%u,1,1,1,\"%s\",\"offline\"", MQTT_IDX, TOPIC_STATUS) != AT_OK) {
    Serial.println("Last Will not accepted (offline is then inferred from telemetry age)");
  }

  char resp[64];
  long r = -1;
  if (atf(10000, "AT+QMTOPEN=%u,\"%s\",%u", MQTT_IDX, MQTT_HOST, (unsigned)MQTT_PORT) != AT_OK ||
      !waitFor("+QMTOPEN:", 75000, resp, sizeof resp) || !fieldInt(resp, 1, &r) || r != 0) {
    Serial.printf("AT+QMTOPEN failed (result %ld: 1 network, 2 port busy, 3 PDP, 4 DNS, 5 TLS)\n", r);
    return false;
  }
  long ret = -1;
  r = -1;
  if (atf(10000, "AT+QMTCONN=%u,\"%s\",\"%s\",\"%s\"", MQTT_IDX, clientId, MQTT_USER, MQTT_PASS) != AT_OK ||
      !waitFor("+QMTCONN:", 30000, resp, sizeof resp) || !fieldInt(resp, 1, &r) || r != 0 || !fieldInt(resp, 2, &ret) || ret != 0) {
    Serial.printf("AT+QMTCONN refused (result %ld, code %ld: 4 bad username/password, 5 not authorized)\n", r, ret);
    atf(5000, "AT+QMTCLOSE=%u", MQTT_IDX);
    return false;
  }
  mqttUp = true;
  if (++msgId == 0) msgId = 1;
  long subResult = -1;
  if (atf(10000, "AT+QMTSUB=%u,%u,\"%s\",1", MQTT_IDX, msgId, TOPIC_CMD) != AT_OK ||
      !waitFor("+QMTSUB:", 20000, resp, sizeof resp) || !fieldInt(resp, 2, &subResult) || subResult != 0) {
    Serial.println("Subscribe to calibration/cmd failed");
    atf(5000, "AT+QMTDISC=%u", MQTT_IDX);
    mqttUp = false;
    return false;
  }
  if (!mqttPublish(TOPIC_STATUS, "online", 1, true)) {
    atf(5000, "AT+QMTDISC=%u", MQTT_IDX);
    mqttUp = false;
    return false;
  }
  publishFailures = 0;
  Serial.printf("MQTT connected as %s, subscribed to %s\n", clientId, TOPIC_CMD);
  return true;
}

// Connects step by step (each step has its own timeout) with a 5 s .. 2 min backoff; after 5 failed
// attempts the modem is restarted (AT+CFUN=1,1).
void ensureLink() {
  if (mqttUp) return;
  if ((int32_t)(millis() - linkRetryAt) < 0) return;
  bool ok = (modemReady || modemInit()) && networkUp() && mqttConnect();
  if (ok) {
    linkFailures = 0;
    linkBackoffMs = 5000;
    nextPublishAt = millis();
    return;
  }
  if (++linkFailures >= 5) {
    Serial.println("Restarting the modem (AT+CFUN=1,1)");
    at("AT+CFUN=1,1", 15000);
    modemReady = false;
    caUploaded = false;
    linkFailures = 0;
  }
  linkRetryAt = millis() + linkBackoffMs;
  linkBackoffMs = linkBackoffMs >= 60000 ? 120000 : linkBackoffMs * 2;
}

bool mqttPublish(const char* topic, const char* payload, uint8_t qos, bool retain) {
  if (!mqttUp) return false;
  size_t len = strlen(payload);
  uint16_t id = 0;
  if (qos) { if (++msgId == 0) msgId = 1; id = msgId; }
  drainModem();
  snprintf(cmdBuf, sizeof cmdBuf, "AT+QMTPUBEX=%u,%u,%u,%u,\"%s\",%u", MQTT_IDX, id, qos, retain ? 1 : 0, topic, (unsigned)len);
  modemWrite(cmdBuf);
  bool ok = waitPrompt(5000);
  if (ok) {
    modem.write((const uint8_t*)payload, len);
    char resp[64];
    long result = -1;
    // +QMTPUBEX: <idx>,<msgid>,<result>   0 sent / acknowledged, 1 retransmitting, 2 failed
    ok = waitFor("+QMTPUBEX:", 20000, resp, sizeof resp) && fieldInt(resp, 2, &result) && (result == 0 || result == 1);
  }
  if (ok) { publishFailures = 0; return true; }
  if (++publishFailures >= 3) {                     // the session is gone even without a +QMTSTAT
    Serial.println("Publishing keeps failing: reconnecting");
    mqttUp = false;
    publishFailures = 0;
  }
  return false;
}

// ---------------------------------------------------------------- Sensors -------------------
bool adsPresent() {
  Wire.beginTransmission(ADS_I2C_ADDR);
  return Wire.endTransmission() == 0;
}

void beginAds() {
  adsReady = ads.begin(ADS_I2C_ADDR);
  if (adsReady) ads.setGain(GAIN_ONE);              // +/-4.096 V: 0.5-2.5 V with headroom
  adsRetryAt = millis() + 10000;
}

float readTempVolts() {
#if USE_ADS_FOR_TEMP
  if (!adsReady) return NAN;
  return ads.computeVolts(ads.readADC_SingleEnded(1));
#else
  return analogReadMilliVolts(TEMP_GPIO_PIN) / 1000.0f;
#endif
}

const char* temperatureStatus(float v) {
  if (!glt500t::isNum(v)) return "adc_error";
  if (v < TEMP_V_MIN_VALID) return "under_range";
  if (v > TEMP_V_MAX_VALID) return "over_range";
  return "ok";
}

// 0.5-2.5 V = 0-60 deg C: (V - 0.5) x 30.
float temperatureC(float v) {
  return TEMP_C_LOW + (v - TEMP_V_LOW) * (TEMP_C_HIGH - TEMP_C_LOW) / (TEMP_V_HIGH - TEMP_V_LOW);
}

void levelFault(const char* status) {
  ring.clear();
  window.clear();                                   // a fault never feeds an Air Calibration
  lastLevelStatus = status;
}

// One ADS1115 level sample: ring (trimmed mean, noise), bare-AIR_CAL window, 30 s routine.
void sampleLevel() {
  uint32_t now = millis();
  if (!adsReady && (int32_t)(now - adsRetryAt) >= 0) beginAds();
  float v = NAN;
  if (adsReady && adsPresent()) v = ads.computeVolts(ads.readADC_SingleEnded(0));
  if (!glt500t::isNum(v)) {                         // no answer on the bus (Wire timeout) or no ADC
    if (adsFailures < 255) ++adsFailures;
    if (adsFailures >= ADC_FAIL_LIMIT) {
      if (!adcError) Serial.println("ADS1115 not answering: level reported as adc_error");
      adcError = true;
      adsReady = false;                             // re-probed every 10 s
      lastLevelV = NAN;
      levelFault("adc_error");
      airCal.feed(NAN, glt500t::LEVEL_NO_DATA, now);
    }
    return;
  }
  adsFailures = 0;
  adcError = false;
  glt500t::LevelStatus s = glt500t::levelStatusFromVoltage(v);
  airCal.feed(v, s, now);
  if (s != glt500t::LEVEL_OK) {
    lastLevelV = v;
    levelFault(glt500t::levelStatusName(s));
    return;
  }
  ring.add(v);
  window.add(v);
  lastLevelV = ring.trimmedMean();
  lastLevelStatus = "ok";
}

// One temperature sample; every 32 samples the block average updates the EMA (a fault resets it).
void sampleTemp() {
  float v = readTempVolts();
  if (!glt500t::isNum(v)) { tempSum = 0; tempN = 0; lastTempV = NAN; return; }
  tempSum += v;
  if (++tempN < TEMP_AVG_SAMPLES) return;
  float avg = tempSum / tempN;
  tempSum = 0;
  tempN = 0;
  bool steady = glt500t::isNum(lastTempV) && strcmp(temperatureStatus(lastTempV), "ok") == 0 &&
                strcmp(temperatureStatus(avg), "ok") == 0;
  lastTempV = steady ? lastTempV + TEMP_EMA_ALPHA * (avg - lastTempV) : avg;
}

void serviceSensors() {
  uint32_t now = millis();
  if ((uint32_t)(now - lastSampleMs) >= LEVEL_SAMPLE_MS) { lastSampleMs = now; sampleLevel(); }
  if ((uint32_t)(now - lastTempSampleMs) >= TEMP_SAMPLE_MS) { lastTempSampleMs = now; sampleTemp(); }
}

// ---------------------------------------------------------------- NVS -----------------------
// The stored calibration survives reboots, brownouts and firmware updates (glt500t::load: CRC-sealed
// primary + backup, field-by-field reading of older records). Defaults are written ONLY when NVS holds
// no calibration at all; a field NVS lacks takes its default without touching the stored ones.
void loadSettings() {
  cal = glt500t::Calibration();
  cal.wireLengthM = DEFAULT_WIRE_LENGTH_M;          // default for a wire length NVS does not hold
  glt500t::LoadStatus st = glt500t::LOAD_BLANK;
  glt500t::load(cal, &st);
  if (st == glt500t::LOAD_BLANK) glt500t::save(cal); // first-ever boot only
  Serial.printf("NVS calibration: %s\n", glt500t::loadStatusName(st));
  Preferences p;
  if (p.begin(glt500t::NVS_NAMESPACE, true)) {
    calCount = p.getUInt("cal_count", 0);
    p.end();
  }
}

void bumpCalCount() {
  Preferences p;
  if (!p.begin(glt500t::NVS_NAMESPACE, false)) return;
  p.putUInt("cal_count", ++calCount);
  p.end();
}

// ---------------------------------------------------------------- Calibration commands ------
// Value printed as SCADA sent it: AIR_CAL 4 decimals (0.1 mV), DENSITY 1, lengths 3 (mm).
void publishAck(const char* key, float value, bool ok, const char* reason) {
  char buf[256], num[24];
  int decimals = strcmp(key, "AIR_CAL") == 0 ? 4 : strcmp(key, "DENSITY") == 0 ? 1 : 3;
  if (ok && glt500t::isNum(value)) snprintf(num, sizeof num, "%.*f", decimals, value);
  else snprintf(num, sizeof num, "null");
  if (ok) {
    snprintf(buf, sizeof buf, "{\"key\":\"%s\",\"value\":%s,\"result\":\"applied\",\"cal_count\":%lu}",
             key, num, (unsigned long)calCount);
  } else {
    snprintf(buf, sizeof buf, "{\"key\":\"%s\",\"value\":null,\"result\":\"rejected\",\"reason\":\"%s\",\"cal_count\":%lu}",
             key, reason, (unsigned long)calCount);
  }
  mqttPublish(TOPIC_ACK, buf, 1, false);
}

bool isAirCalCommand(const char* m) {
  while (*m == ' ') ++m;
  if (*m == '{') return strstr(m, "\"air_zero_v\"") != nullptr;
  static const char k[] = "AIR_CAL";
  for (size_t i = 0; i < sizeof k - 1; ++i) {
    if (toupper((unsigned char)m[i]) != k[i]) return false;
  }
  return m[sizeof k - 1] == '\0' || m[sizeof k - 1] == '=';
}

bool isAirCalStart(const char* m) {
  while (*m == ' ') ++m;
  return strncasecmp(m, "AIR_CAL=START", 13) == 0 && m[13] == '\0';
}

// AIR_CAL and AIR_CAL=START measure the probe now, so they need it in range. AIR_CAL=<V> and the JSON
// form store a value SCADA already holds (e.g. the backend restoring the saved calibration after a
// reboot): accepted whatever the probe reads.
bool isLiveAirCapture(const char* m) {
  while (*m == ' ') ++m;
  if (isAirCalStart(m)) return true;
  return isAirCalCommand(m) && *m != '{' && m[7] == '\0';
}

void logCalibration() {
  Serial.printf("Calibration: air zero %.4f V, wire %.3f m, casing %.3f m, correction %.3f m, density %.1f kg/m3\n",
                cal.airZeroV, cal.wireLengthM, cal.casingHeightM, cal.correctionM, cal.waterDensityKgM3);
}

// AIR_CAL / AIR_CAL=<V> / WIRE / CASING / CORRECTION / DENSITY / {json}: validated, applied and stored by
// glt500t::applyCommand, then acknowledged so SCADA shows the controller holds the same calibration.
// AIR_CAL=START starts the 30-second routine; its ACK is published by finishAirCal().
void handleCommand(const char* msg) {
  Serial.printf("Command: %s\n", msg);
  if (airCal.running() && isAirCalCommand(msg)) {
    publishAck("AIR_CAL", NAN, false, "busy");      // one Air Calibration at a time
    return;
  }
  if (isLiveAirCapture(msg) && strcmp(lastLevelStatus, "ok") != 0) {
    char reason[72];
    if (isAirCalStart(msg)) snprintf(reason, sizeof reason, "sensor_fault");
    else snprintf(reason, sizeof reason, "sensor %s: connect sensor in open air", lastLevelStatus);
    const char* trimmed = msg;
    while (*trimmed == ' ') ++trimmed;
    publishAck(*trimmed == '{' ? "CAL" : "AIR_CAL", NAN, false, reason);
    return;
  }
  float liveV = window.mean();
  glt500t::CommandResult r = glt500t::applyCommand(msg, cal, liveV, glt500t::levelStatusFromVoltage(liveV));
  if (r.handled && r.startAirCal) {
    airCal.start(millis());
    Serial.println("Air Calibration: 30 s, keep the probe still in open air");
    return;
  }
  if (!r.handled) {
    if (r.key[0]) publishAck(r.key, NAN, false, "unknown_key");   // KEY=value with an unsupported key
    return;
  }
  if (r.ok) bumpCalCount();
  publishAck(r.key, r.value, r.ok, r.reason);
  if (r.ok) {
    logCalibration();
    nextPublishAt = millis();                       // telemetry with the new values right away
  }
}

// The 30 s are over: store the averaged air zero (through applyCommand, same checks) or say why not.
void finishAirCal(const glt500t::AirCalRoutine::Result& res) {
  Serial.printf("Air Calibration: %lu samples, average %.4f V, spread %.4f V, %s\n", (unsigned long)res.samples,
                res.averageV, res.spreadV, res.ok ? "ok" : res.reason);
  if (!res.ok) { publishAck("AIR_CAL", NAN, false, res.reason); return; }
  char m[32];
  snprintf(m, sizeof m, "AIR_CAL=%.4f", res.averageV);
  glt500t::CommandResult r = glt500t::applyCommand(m, cal, res.averageV, glt500t::LEVEL_OK);
  if (r.ok) bumpCalCount();
  publishAck("AIR_CAL", r.value, r.ok, r.reason);
  if (r.ok) {
    logCalibration();
    nextPublishAt = millis();
  }
}

void processInbox() {
  while (inboxCount) {
    char msg[513];
    strcpy(msg, inbox[inboxHead].payload);
    inboxHead = (inboxHead + 1) % (sizeof inbox / sizeof inbox[0]);
    --inboxCount;
    handleCommand(msg);
  }
}

// ---------------------------------------------------------------- Telemetry -----------------
void appendf(char* buf, size_t cap, size_t& len, const char* fmt, ...) __attribute__((format(printf, 4, 5)));
void appendf(char* buf, size_t cap, size_t& len, const char* fmt, ...) {
  if (len >= cap) return;
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(buf + len, cap - len, fmt, ap);
  va_end(ap);
  if (n > 0) len += (size_t)n;
  if (len >= cap) len = cap - 1;
}

void publishTelemetry() {
  // Level: trimmed mean of the last 64 in-range samples, or the faulty raw voltage.
  float levelV = lastLevelV;
  bool levelOk = strcmp(lastLevelStatus, "ok") == 0;
  glt500t::Reading r = glt500t::evaluate(levelV, cal, adcError);
  float noiseMv = levelOk ? ring.stddev() * 1000.0f : NAN;
  const char* tStatus = temperatureStatus(lastTempV);

  char json[900];
  size_t n = 0;
  appendf(json, sizeof json, n, "{");
  if (r.valid && levelOk) appendf(json, sizeof json, n, "\"water_level_bgl_m\":%.3f,", r.bglM);
  if (levelOk && glt500t::isNum(r.waterDepthM)) {
    appendf(json, sizeof json, n, "\"depth_m\":%.3f,\"head_m\":%.3f,\"dtw_m\":%.3f,", r.waterDepthM, r.waterDepthM, r.dtwM);
  }
  if (glt500t::isNum(noiseMv)) appendf(json, sizeof json, n, "\"noise_mv\":%.2f,", noiseMv);
  if (strcmp(tStatus, "ok") == 0) appendf(json, sizeof json, n, "\"temperature_c\":%.2f,", temperatureC(lastTempV));
  if (glt500t::isNum(levelV)) appendf(json, sizeof json, n, "\"level_voltage_v\":%.4f,", levelV);
  if (glt500t::isNum(lastTempV)) appendf(json, sizeof json, n, "\"temperature_voltage_v\":%.4f,", lastTempV);
  appendf(json, sizeof json, n, "\"wire_length_m\":%.3f,\"casing_height_m\":%.3f,\"air_zero_v\":%.4f,\"correction_m\":%.3f,",
          cal.wireLengthM, cal.casingHeightM, cal.airZeroV, cal.correctionM);
  appendf(json, sizeof json, n, "\"water_density_kg_m3\":%.1f,", cal.waterDensityKgM3);
  appendf(json, sizeof json, n, "\"uptime_s\":%lu,\"level_status\":\"%s\",\"temperature_status\":\"%s\",\"field_status\":\"%s\",",
          (unsigned long)(uptimeMs / 1000ULL), lastLevelStatus, tStatus, glt500t::fieldStatusName(r.fieldStatus));
  appendf(json, sizeof json, n, "\"cal_count\":%lu,\"seq\":%lu,\"signal_csq\":%d,\"fw\":\"%s\"}",
          (unsigned long)calCount, (unsigned long)++seq, signalCsq, FW_VERSION);
  mqttPublish(TOPIC_TELEMETRY, json, 0, false);
}

// ---------------------------------------------------------------- Arduino -------------------
void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.printf("\nGLT500T EC200U controller %s, topic %s\n", FW_VERSION, TOPIC_TELEMETRY);
  beginWdt();

  Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
  Wire.setTimeOut(I2C_TIMEOUT_MS);
  beginAds();
  if (!adsReady) {
    Serial.println("ADS1115 not found at 0x48: level reported as adc_error");
    adsFailures = ADC_FAIL_LIMIT - 1;               // the first sample reports adc_error
  }
#if !USE_ADS_FOR_TEMP
  analogSetPinAttenuation(TEMP_GPIO_PIN, ADC_11db);  // 0-3.1 V
#endif
  loadSettings();
  logCalibration();

  modem.setRxBufferSize(2048);
  modem.begin(MODEM_BAUD, SERIAL_8N1, MODEM_RX_PIN, MODEM_TX_PIN);
  sampleLevel();
  for (int i = 0; i < TEMP_AVG_SAMPLES; ++i) sampleTemp();   // first temperature block before the first publish
  uptimeLast = millis();
}

void loop() {
  feedWdt();
  uint32_t now = millis();
  uptimeMs += (uint32_t)(now - uptimeLast);
  uptimeLast = now;

  serviceSensors();

  ensureLink();
  drainModem();                                     // +QMTRECV / +QMTSTAT between publishes
  processInbox();

  glt500t::AirCalRoutine::Result res;
  if (airCal.poll(millis(), res)) {
    if (mqttUp) finishAirCal(res);
    else Serial.println("Air Calibration finished while offline: result discarded, run it again");
  }

  if (mqttUp) {
    if ((uint32_t)(millis() - lastCsqMs) >= 30000) readCsq();
    if ((int32_t)(millis() - nextPublishAt) >= 0) {
      nextPublishAt = millis() + PUBLISH_INTERVAL_MS;
      publishTelemetry();
    }
  }
  delay(5);
}

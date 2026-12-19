/*
  SpaceIoT 4G I/O controller firmware — protocol v2, fleet commissioning
  Hardware: ESP32 + Quectel EC200U-CN (UART2), 4 DI / 4 DO / 2 AI / 2 AO.
  Pins and board identity come from config.h, generated from the board profile in SpaceIoT
  (BOARD_PROFILE_CODE / BOARD_HW_REV / BOARD_PINOUT_HASH + PIN_* / *_INIT defines).

  Provisioning (see docs/controllers-4g.md):
    - MANUAL: CTRL_ID + CTRL_MQTT_PASSWORD compiled in (from "Issue credentials").
    - ZERO-TOUCH: credentials live in NVS (Preferences "spaceiot"). When none are stored, the
      controller reads its ESP32 MAC, modem IMEI (AT+GSN) and SIM ICCID (AT+QCCID) and calls
      POST https://BOOTSTRAP_HOST/api/controllers/bootstrap with the X-Provisioning-Token header and
      its board profile metadata. 200 → CTRL_ID + MQTT password saved to NVS. Refusals are
      reported with distinct diagnostic codes and retried after ~60 s. If the broker keeps refusing
      the stored password (credentials reset by an operator), the stored credentials are erased and
      the controller bootstraps again.

  MQTT (per-controller identity):
    client ID = username = CTRL_ID, password = its own MQTT password
    publish   controllers/<CTRL_ID>/state  {"di":[..4],"do":[..4],"ai_v":[..2],"ao_v":[..2],
                                            "uptime_s":N,"fw":"..","proto":2,"csq":N,"rssi_dbm":N,
                                            "op":"<operator>","vbat_mv":N}   (op/vbat_mv when known)
    publish   controllers/<CTRL_ID>/ack    {"id":"<commandId>","st":"ok"|"rejected","code":"..."}
    subscribe controllers/<CTRL_ID>/cmd    {"id":"<commandId>","ch":"DO1".."AO2","v":<number>}

  Safety:
    - All outputs are driven to their OFF level before the modem is touched, on every boot.
    - Commands are applied only from the authorized command topic, only with a well-formed
      command ID, only for known channels and in-range values; anything else is rejected (ACK).
    - A repeated command ID is never applied twice.
    - Clean MQTT session, QoS 0 subscription: the broker never replays old commands on reconnect.
    - Fail-safe (FAILSAFE_AFTER_S) drives outputs to safe state after link loss: 300 s when
      config.h does not define it; an explicit 0 keeps the old "hold last state" behaviour.
    - MQTT last will: the broker publishes "offline" on controllers/<CTRL_ID>/state when the
      session dies without a DISCONNECT (4G drop, power loss), so the platform shows the
      controller offline at once.
    - Secrets (MQTT password, provisioning token, bootstrap response) are never printed.
*/
#include <Arduino.h>
#include <Preferences.h>
#include <esp_task_wdt.h>
#include <esp_timer.h>
#include <esp_mac.h>

// Values used by config.h (defined before it is included).
#define PROVISIONING_MANUAL     1
#define PROVISIONING_ZERO_TOUCH 2
#define DI_PULL_NONE 0
#define DI_PULL_UP   1
#define DI_PULL_DOWN 2

#if __has_include("config.h")
#include "config.h"
#else
#error "Generate config.h in SpaceIoT (Sketch Configuration card) or copy config.example.h to config.h (see docs/controllers-4g.md)."
#endif
// This sketch drives exactly 4 DI / 4 DO / 2 AI / 2 AO. A config.h generated for another I/O mix
// (Only AI, Only DI, Only DO, custom) goes with the generated SpaceIoT library sketch instead.
#if defined(SPACEIOT_DI_COUNT) && (SPACEIOT_DI_COUNT != 4 || SPACEIOT_DO_COUNT != 4 || SPACEIOT_AI_COUNT != 2 || SPACEIOT_AO_COUNT != 2)
#error "config.h is for a board with another I/O mix: use the SpaceIoT starter sketch generated with it (Fleet > Firmware files)."
#endif

// FW-03: safe default when config.h (an older or hand-written one) does not set the fail-safe.
// config.h may still set 0 deliberately (hold outputs on link loss); that choice is reported at
// compile time so it is never silent.
#ifndef FAILSAFE_AFTER_S
#define FAILSAFE_AFTER_S 300
#endif
static_assert(FAILSAFE_AFTER_S >= 0, "FAILSAFE_AFTER_S must be >= 0 seconds (0 = hold outputs on link loss)");
#if FAILSAFE_AFTER_S == 0
#warning "FAILSAFE_AFTER_S is 0: outputs HOLD their last state when the 4G link is lost. Set a site-appropriate timeout (e.g. 300) unless holding is intended."
#endif

#define FW_VERSION "spaceiot-4gio-3.0.0"
#define PROTO_VERSION 2

#if !defined(BOARD_PROFILE_CODE) || !defined(BOARD_HW_REV) || !defined(BOARD_PINOUT_HASH)
#error "config.h must define BOARD_PROFILE_CODE, BOARD_HW_REV and BOARD_PINOUT_HASH (generate it from the board profile)."
#endif
#if !defined(PROVISIONING_MODE) || (PROVISIONING_MODE != PROVISIONING_MANUAL && PROVISIONING_MODE != PROVISIONING_ZERO_TOUCH)
#error "config.h must set PROVISIONING_MODE to PROVISIONING_MANUAL or PROVISIONING_ZERO_TOUCH."
#endif

constexpr bool hasPlaceholder(const char *s) {
  return *s == 0 ? false
    : (s[0] == 'R' && s[1] == 'E' && s[2] == 'P' && s[3] == 'L' && s[4] == 'A' && s[5] == 'C' && s[6] == 'E') || hasPlaceholder(s + 1);
}
constexpr size_t cstrlen(const char *s) { return *s ? 1 + cstrlen(s + 1) : 0; }
static_assert(cstrlen(BOARD_PINOUT_HASH) == 64, "BOARD_PINOUT_HASH must be the 64-character hash from the board profile");
static_assert(!hasPlaceholder(MQTT_HOST), "config.h: MQTT_HOST still contains a REPLACE placeholder");
#if PROVISIONING_MODE == PROVISIONING_MANUAL
static_assert(!hasPlaceholder(CTRL_ID) && !hasPlaceholder(CTRL_MQTT_PASSWORD), "config.h still contains REPLACE placeholders");
static_assert(sizeof(CTRL_ID) == 21, "CTRL_ID must be the MQTT identity: c4g- followed by 16 hex characters");
#else
static_assert(!hasPlaceholder(PROVISIONING_TOKEN) && !hasPlaceholder(BOOTSTRAP_HOST), "config.h: set PROVISIONING_TOKEN and BOOTSTRAP_HOST");
static_assert(cstrlen(PROVISIONING_TOKEN) == 47, "PROVISIONING_TOKEN must be the spt_… batch token (47 characters)");
#endif

// ── Pins (from the board profile) ───────────────────────────────────────────
static const uint8_t DI_PINS[] = DI_PINS_INIT;
static const uint8_t DI_PULL[] = DI_PULL_INIT;
static const uint8_t DI_ACTIVE_LOW[] = DI_ACTIVE_LOW_INIT;
static const uint8_t DO_PINS[] = DO_PINS_INIT;
static const uint8_t DO_ACTIVE_LOW[] = DO_ACTIVE_LOW_INIT;
static const uint8_t AI_PINS[] = AI_PINS_INIT;
static const uint8_t AO_PINS[] = AO_PINS_INIT;
static_assert(sizeof(DI_PINS) == 4 && sizeof(DI_PULL) == 4 && sizeof(DI_ACTIVE_LOW) == 4, "4 DI channels expected (protocol v2)");
static_assert(sizeof(DO_PINS) == 4 && sizeof(DO_ACTIVE_LOW) == 4, "4 DO channels expected (protocol v2)");
static_assert(sizeof(AI_PINS) == 2 && sizeof(AO_PINS) == 2, "2 AI and 2 AO channels expected (protocol v2)");
static const float AO_FULL_SCALE_V = 3.3f;

// ── Timing ──────────────────────────────────────────────────────────────────
static const uint32_t WDT_TIMEOUT_S = 150;           // longest single AT wait is 75 s; WDT fed inside waits
static const uint32_t TELEMETRY_INTERVAL_MS = 2000;
static const uint32_t SIGNAL_INTERVAL_MS = 30000;
static const uint32_t REG_TIMEOUT_MS = 180000;       // network registration budget per attempt
static const uint32_t BACKOFF_MIN_MS = 5000;
static const uint32_t BACKOFF_MAX_MS = 300000;
static const uint32_t BOOTSTRAP_RETRY_MS = 60000;    // refused / failed bootstrap: retry after ~60 s
static const uint8_t MODEM_RESET_AFTER_FAILS = 6;
static const uint8_t AUTH_REFUSALS_BEFORE_REBOOTSTRAP = 3;
static const uint8_t MQTT_IDX = 0;
static const uint8_t HTTP_SSL_CONTEXT = 1;

HardwareSerial Modem(2);
Preferences nvs;

// ── Identity / endpoint (compiled in for manual mode, from NVS for zero-touch) ──
static String ctrlId, mqttPass, mqttHost = MQTT_HOST, cellApn = CELL_APN;
static uint16_t mqttPort = MQTT_PORT;
static String topicState, topicCmd, topicAck;

// ── State ───────────────────────────────────────────────────────────────────
static bool diState[4], doState[4];
static float aiVoltage[2], aoSetpoint[2];
static int csq = 99;
static String operatorName;          // from AT+COPS?; empty = not reported
static int supplyMv = 0;             // from AT+CBC; 0 = not reported
static bool mqttReady = false;
static bool telemetryDirty = true;
static bool quietLog = false;        // true while secrets may cross the UART (bootstrap response)
static uint16_t msgId = 1;
static String rxLine, lastResponse;
static uint32_t nextAttemptAt = 0, backoffMs = BACKOFF_MIN_MS, linkLostAt = 0;
static uint8_t consecutiveFails = 0, authRefusals = 0;
static bool failsafeApplied = false;

// Command IDs already applied (never apply the same ID twice).
static char recentIds[8][37];
static uint8_t recentIdx = 0;

// ACKs are queued from the URC handler and published from loop() (never nested inside an AT wait).
struct PendingAck { char id[37]; bool ok; char code[24]; };
static PendingAck ackQueue[4];
static uint8_t ackCount = 0;

enum Diag : uint8_t {
  D_OK = 0, D_MODEM = 10, D_SIM = 20, D_REG = 30, D_PDP = 40, D_MQTT_OPEN = 50, D_MQTT_CONN = 60, D_MQTT_SUB = 70,
  // Bootstrap (zero-touch)
  D_BOOT_FAILED = 80,            // HTTP/TLS/network error or unexpected response
  D_BOOT_NOT_REGISTERED = 81,    // 404 CONTROLLER_NOT_REGISTERED — register this IMEI in SpaceIoT
  D_BOOT_ALREADY_PROVISIONED = 82, // 409 ALREADY_PROVISIONED — an operator must Reset Provisioning
  D_BOOT_PROFILE_MISMATCH = 83,  // 409 HARDWARE_PROFILE_MISMATCH — wrong config.h for this PCB revision
  D_BOOT_IDENTITY_MISMATCH = 84, // 409 HARDWARE_IDENTITY_MISMATCH — MAC / ICCID differ from the record
  D_BOOT_NOT_ARMED = 85,         // 409 PROVISIONING_NOT_ARMED — arm the controller in SpaceIoT
  D_BOOT_BAD_TOKEN = 86,         // 401 — token invalid, expired, revoked or used up
  D_BOOT_SCOPE = 87,             // 403 TOKEN_SCOPE_MISMATCH — token not valid for this controller
  D_BOOT_RATE_LIMITED = 88,      // 429
  D_BOOT_IDENTIFIERS = 89,       // could not read IMEI / MAC from the hardware
};
static Diag lastDiag = D_OK;

static uint64_t uptimeSeconds() { return (uint64_t)(esp_timer_get_time() / 1000000ULL); } // no 49-day wrap
static void feedWdt() { esp_task_wdt_reset(); }

// ── Modem I/O ───────────────────────────────────────────────────────────────
static void handleUrc(const String &line);

static void consumeModemChar(char c) {
  if (c == '\r') return;
  if (c == '\n') {
    if (rxLine.length()) {
      if (!quietLog && rxLine.indexOf("QMTCONN=") < 0) Serial.println(rxLine);   // never log a connect line or secrets
      handleUrc(rxLine);
    }
    rxLine = "";
  } else if (rxLine.length() < 600) {
    rxLine += c;
  } else {
    rxLine = "";   // overlong line: drop (UART noise)
  }
}

static void pumpModem() { while (Modem.available()) consumeModemChar((char)Modem.read()); }

/**
 * Send an AT command and wait (bounded) for `wanted`. A wanted URC prefix ending in "," or ": "
 * waits for its line end. URCs keep being handled; the WDT is fed.
 */
static bool sendAndWait(const String &cmd, const String &wanted, uint32_t timeoutMs, bool secret = false) {
  lastResponse = "";
  if (cmd.length()) {
    Serial.print(">> ");
    Serial.println(secret ? String("<redacted AT command>") : cmd);
    Modem.print(cmd);
    Modem.print("\r\n");
  }
  const bool prefix = wanted.endsWith(",") || wanted.endsWith(": ");
  const uint32_t started = millis();
  while (millis() - started < timeoutMs) {
    while (Modem.available()) {
      char c = (char)Modem.read();
      consumeModemChar(c);
      if (lastResponse.length() < 1024) lastResponse += c;
      int at = lastResponse.indexOf(wanted);
      if (at >= 0) {
        if (!prefix) return true;                                     // exact token
        if (lastResponse.indexOf('\n', at) >= 0) return true;         // prefix: wait for line end
      }
      if (lastResponse.indexOf("ERROR") >= 0) return false;
    }
    feedWdt();
    delay(2);
  }
  Serial.println("timeout waiting for: " + wanted);
  return false;
}

static String query(const String &cmd, uint32_t ms) {
  sendAndWait(cmd, "OK", ms);
  return lastResponse;
}

// ── Outputs ─────────────────────────────────────────────────────────────────
static void writeDo(uint8_t ch, bool on) {
  doState[ch] = on;
  digitalWrite(DO_PINS[ch], (on != (DO_ACTIVE_LOW[ch] != 0)) ? HIGH : LOW);
  telemetryDirty = true;
}

static void writeAo(uint8_t ch, float volts) {
  volts = constrain(volts, 0.0f, AO_FULL_SCALE_V);
  uint8_t code = (uint8_t)lroundf((volts / AO_FULL_SCALE_V) * 255.0f);
  aoSetpoint[ch] = (code / 255.0f) * AO_FULL_SCALE_V;
  dacWrite(AO_PINS[ch], code);
  telemetryDirty = true;
}

static void allOutputsSafe() {
  for (uint8_t i = 0; i < 4; ++i) writeDo(i, false);
  for (uint8_t i = 0; i < 2; ++i) writeAo(i, 0.0f);
}

// ── Commands (protocol v2) ──────────────────────────────────────────────────
static void queueAck(const String &id, bool ok, const char *code) {
  if (ackCount >= 4) return;   // bounded; the backend times the command out if an ACK is lost
  PendingAck &a = ackQueue[ackCount++];
  strncpy(a.id, id.c_str(), sizeof(a.id) - 1); a.id[sizeof(a.id) - 1] = 0;
  a.ok = ok;
  strncpy(a.code, code ? code : "", sizeof(a.code) - 1); a.code[sizeof(a.code) - 1] = 0;
}

static bool validCommandId(const String &id) {
  if (id.length() != 36) return false;
  for (uint8_t i = 0; i < 36; ++i) {
    char c = id[i];
    bool dash = (i == 8 || i == 13 || i == 18 || i == 23);
    if (dash ? c != '-' : !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
  }
  return true;
}

static bool seenRecently(const String &id) {
  for (uint8_t i = 0; i < 8; ++i) if (id == recentIds[i]) return true;
  return false;
}

static String jsonString(const String &json, const char *key) {
  String k = String("\"") + key + "\":\"";
  int at = json.indexOf(k);
  if (at < 0) return "";
  int start = at + k.length();
  int end = json.indexOf('"', start);
  return end > start ? json.substring(start, end) : "";
}

static bool jsonNumber(const String &json, const char *key, float &out) {
  String k = String("\"") + key + "\":";
  int at = json.indexOf(k);
  if (at < 0) return false;
  int start = at + k.length();
  int end = start;
  while (end < (int)json.length() && (isdigit(json[end]) || json[end] == '.' || json[end] == '-')) ++end;
  if (end == start) return false;
  out = json.substring(start, end).toFloat();
  return true;
}

static void handleCommandPayload(const String &payload) {
  String id = jsonString(payload, "id");
  if (!validCommandId(id)) { Serial.println("command ignored: missing/invalid id"); return; }  // cannot ACK without an ID
  if (seenRecently(id)) { queueAck(id, true, "duplicate"); return; }                            // never apply twice

  String ch = jsonString(payload, "ch");
  float v;
  if (!jsonNumber(payload, "v", v)) { queueAck(id, false, "bad_value"); return; }

  if (ch.length() == 3 && ch.startsWith("DO") && ch[2] >= '1' && ch[2] <= '4') {
    if (v != 0.0f && v != 1.0f) { queueAck(id, false, "bad_value"); return; }
    writeDo(ch[2] - '1', v == 1.0f);
  } else if (ch.length() == 3 && ch.startsWith("AO") && ch[2] >= '1' && ch[2] <= '2') {
    if (v < 0.0f || v > AO_FULL_SCALE_V) { queueAck(id, false, "value_out_of_range"); return; }
    writeAo(ch[2] - '1', v);
  } else {
    queueAck(id, false, "bad_channel");
    return;
  }
  strncpy(recentIds[recentIdx], id.c_str(), 36); recentIds[recentIdx][36] = 0;
  recentIdx = (recentIdx + 1) % 8;
  Serial.println("applied " + ch + "=" + String(v, 2));
  queueAck(id, true, nullptr);
}

/** +QMTRECV: <idx>,<msgid>,"<topic>",<len>,"<payload>"  (recv/mode 0,1) */
static void handleUrc(const String &line) {
  if (line.startsWith("+QMTSTAT:")) {           // broker / link closed the session
    mqttReady = false;
    return;
  }
  if (!line.startsWith("+QMTRECV:") || !topicCmd.length()) return;
  String marker = String("\"") + topicCmd + "\",";
  int at = line.indexOf(marker);
  if (at < 0) return;                           // only the authorized command topic is honoured
  int lenEnd = line.indexOf(',', at + marker.length());
  if (lenEnd < 0) return;
  String payload = line.substring(lenEnd + 1);
  payload.trim();
  if (payload.startsWith("\"") && payload.endsWith("\"")) payload = payload.substring(1, payload.length() - 1);
  if (payload.length() > 200) return;
  handleCommandPayload(payload);
}

// ── Telemetry ───────────────────────────────────────────────────────────────
static void sampleInputs() {
  for (uint8_t i = 0; i < 4; ++i) diState[i] = (digitalRead(DI_PINS[i]) == HIGH) != (DI_ACTIVE_LOW[i] != 0);
  for (uint8_t i = 0; i < 2; ++i) aiVoltage[i] = (analogReadMilliVolts(AI_PINS[i]) / 1000.0f) * AI_TERMINAL_SCALE[i];
}

static String buildTelemetry() {
  String j = "{\"di\":[";
  for (uint8_t i = 0; i < 4; ++i) { if (i) j += ','; j += diState[i] ? '1' : '0'; }
  j += "],\"do\":[";
  for (uint8_t i = 0; i < 4; ++i) { if (i) j += ','; j += doState[i] ? '1' : '0'; }
  j += "],\"ai_v\":[";
  for (uint8_t i = 0; i < 2; ++i) { if (i) j += ','; j += String(aiVoltage[i], 3); }
  j += "],\"ao_v\":[";
  for (uint8_t i = 0; i < 2; ++i) { if (i) j += ','; j += String(aoSetpoint[i], 2); }
  j += "],\"uptime_s\":" + String((unsigned long)uptimeSeconds());
  j += ",\"fw\":\"" FW_VERSION "\",\"proto\":" + String(PROTO_VERSION);
  if (csq >= 0 && csq <= 31) j += ",\"csq\":" + String(csq) + ",\"rssi_dbm\":" + String(-113 + 2 * csq);
  if (operatorName.length()) j += ",\"op\":\"" + operatorName + "\"";
  if (supplyMv) j += ",\"vbat_mv\":" + String(supplyMv);
  j += "}";
  return j;
}

static bool publish(const String &topic, const String &payload) {
  uint16_t id = msgId++;
  if (msgId == 0) msgId = 1;
  String cmd = "AT+QMTPUBEX=" + String(MQTT_IDX) + "," + String(id) + ",0,0,\"" + topic + "\"," + String(payload.length());
  if (!sendAndWait(cmd, ">", 10000)) return false;
  Modem.print(payload);
  return sendAndWait("", "+QMTPUBEX: " + String(MQTT_IDX) + "," + String(id) + ",0", 20000);
}

// Keeps only characters the backend accepts for "op" (letters, digits, space . & + ( ) ' - _),
// max 32, starting with a letter or digit. Anything else (including quotes) is dropped, so the
// value can never break the JSON payload. Empty result = operator not reported.
static String cleanOperator(const String &raw) {
  String out;
  for (size_t i = 0; i < raw.length() && out.length() < 32; ++i) {
    char c = raw[i];
    bool ok = isalnum((unsigned char)c) || c == ' ' || c == '.' || c == '&' || c == '+' || c == '(' || c == ')' || c == '\'' || c == '-' || c == '_';
    if (ok && (out.length() > 0 || isalnum((unsigned char)c))) out += c;
  }
  out.trim();
  return out;
}

// Value after the last comma of a "+TAG: a,b,c" line, or -1.
static long lastFieldOf(const String &r, const char *tag) {
  int at = r.indexOf(tag);
  if (at < 0) return -1;
  int eol = r.indexOf('\n', at);
  String line = eol >= 0 ? r.substring(at, eol) : r.substring(at);
  int comma = line.lastIndexOf(',');
  return comma >= 0 ? line.substring(comma + 1).toInt() : -1;
}

static void readSignal() {
  String r = query("AT+CSQ", 3000);
  int at = r.indexOf("+CSQ: ");
  if (at >= 0) csq = r.substring(at + 6).toInt();

  // Operator name. AT+COPS=3,0 only selects the long alphanumeric FORMAT for the read below;
  // it does not trigger network selection.
  static bool copsFormatSet = false;
  if (!copsFormatSet) copsFormatSet = sendAndWait("AT+COPS=3,0", "OK", 3000);
  String o = query("AT+COPS?", 5000);          // +COPS: 0,0,"Vi India",7
  int q1 = o.indexOf("+COPS: ");
  q1 = q1 >= 0 ? o.indexOf('"', q1) : -1;
  int q2 = q1 >= 0 ? o.indexOf('"', q1 + 1) : -1;
  operatorName = (q1 >= 0 && q2 > q1 + 1) ? cleanOperator(o.substring(q1 + 1, q2)) : String();

  // Modem supply voltage in mV: +CBC: <bcs>,<bcl>,<voltage>. Out-of-range = not reported.
  long mv = lastFieldOf(query("AT+CBC", 3000), "+CBC: ");
  supplyMv = (mv >= 2500 && mv <= 30000) ? (int)mv : 0;
}

// ── Identity & NVS ──────────────────────────────────────────────────────────
static bool validCtrlId(const String &id) {
  if (id.length() != 20 || !id.startsWith("c4g-")) return false;
  for (uint8_t i = 4; i < 20; ++i) if (!isxdigit((unsigned char)id[i]) || isupper((unsigned char)id[i])) return false;
  return true;
}

static void setIdentity(const String &id, const String &pass) {
  ctrlId = id;
  mqttPass = pass;
  topicState = "controllers/" + ctrlId + "/state";
  topicCmd = "controllers/" + ctrlId + "/cmd";
  topicAck = "controllers/" + ctrlId + "/ack";
}

static bool haveCredentials() { return validCtrlId(ctrlId) && mqttPass.length() >= 16; }

#if PROVISIONING_MODE == PROVISIONING_ZERO_TOUCH
static void loadStoredCredentials() {
  nvs.begin("spaceiot", true);
  String id = nvs.getString("ctrl_id", ""), pw = nvs.getString("mqtt_pw", "");
  String host = nvs.getString("mqtt_host", ""), apn = nvs.getString("apn", "");
  uint16_t port = nvs.getUShort("mqtt_port", 0);
  String storedHash = nvs.getString("pinout", "");
  nvs.end();
  if (validCtrlId(id) && pw.length() >= 16) {
    setIdentity(id, pw);
    if (host.length()) mqttHost = host;
    if (port) mqttPort = port;
    if (apn.length()) cellApn = apn;
    if (storedHash.length() && storedHash != BOARD_PINOUT_HASH) Serial.println("warning: stored credentials were issued for a different pinout");
    Serial.println("credentials loaded from NVS for " + ctrlId);
  } else {
    Serial.println("no stored credentials: zero-touch bootstrap needed");
  }
}

static void saveCredentials(const String &id, const String &pw, const String &host, uint16_t port, const String &apn) {
  nvs.begin("spaceiot", false);
  nvs.putString("ctrl_id", id);
  nvs.putString("mqtt_pw", pw);
  if (host.length()) nvs.putString("mqtt_host", host); else nvs.remove("mqtt_host");
  if (port) nvs.putUShort("mqtt_port", port); else nvs.remove("mqtt_port");
  if (apn.length()) nvs.putString("apn", apn); else nvs.remove("apn");
  nvs.putString("pinout", BOARD_PINOUT_HASH);
  nvs.end();
}

static void eraseCredentials() {
  nvs.begin("spaceiot", false);
  nvs.clear();
  nvs.end();
  ctrlId = ""; mqttPass = ""; topicState = ""; topicCmd = ""; topicAck = "";
  mqttHost = MQTT_HOST; mqttPort = MQTT_PORT; cellApn = CELL_APN;
  Serial.println("stored credentials erased: will bootstrap again");
}

static String readImei() {
  String r = query("AT+GSN", 3000);
  for (int i = 0; i + 15 <= (int)r.length(); ++i) {
    bool all = true;
    for (int k = 0; k < 15 && all; ++k) all = isdigit((unsigned char)r[i + k]);
    if (all && (i + 15 == (int)r.length() || !isdigit((unsigned char)r[i + 15]))) return r.substring(i, i + 15);
  }
  return "";
}

static String readIccid() {
  String r = query("AT+QCCID", 3000);       // +QCCID: 89911012345678901234
  int at = r.indexOf("+QCCID: ");
  if (at < 0) return "";
  String v;
  for (int i = at + 8; i < (int)r.length() && v.length() < 22; ++i) {
    char c = r[i];
    if (isdigit((unsigned char)c)) v += c; else if (c == 'F' || c == 'f') continue; else break;
  }
  return v.length() >= 18 ? v : "";
}

static String readMac() {
  uint8_t m[6];
  if (esp_read_mac(m, ESP_MAC_WIFI_STA) != ESP_OK) return "";
  char buf[18];
  snprintf(buf, sizeof(buf), "%02X:%02X:%02X:%02X:%02X:%02X", m[0], m[1], m[2], m[3], m[4], m[5]);
  return String(buf);
}

/** Read the HTTP response body (AT+QHTTPREAD) without logging it: it may contain the password. */
static String readHttpBody(uint32_t timeoutMs) {
  Modem.print("AT+QHTTPREAD=80\r\n");
  String raw;
  const uint32_t started = millis();
  while (millis() - started < timeoutMs && raw.indexOf("+QHTTPREAD:") < 0 && raw.length() < 2048) {
    while (Modem.available() && raw.length() < 2048) raw += (char)Modem.read();
    feedWdt();
    delay(2);
  }
  int s = raw.indexOf("CONNECT");
  int b = s >= 0 ? raw.indexOf('{', s) : -1;
  int e = raw.lastIndexOf('}');
  return (b >= 0 && e > b) ? raw.substring(b, e + 1) : "";
}

// uint8_t (not Diag) in signatures: the Arduino prototype generator places prototypes before the enum.
static uint8_t bootstrapDiag(int httpCode, const String &body) {
  String code = jsonString(body, "code");
  if (httpCode == 404) return D_BOOT_NOT_REGISTERED;
  if (httpCode == 401) return D_BOOT_BAD_TOKEN;
  if (httpCode == 403) return D_BOOT_SCOPE;
  if (httpCode == 429) return D_BOOT_RATE_LIMITED;
  if (code == "ALREADY_PROVISIONED") return D_BOOT_ALREADY_PROVISIONED;
  if (code == "HARDWARE_PROFILE_MISMATCH") return D_BOOT_PROFILE_MISMATCH;
  if (code == "HARDWARE_IDENTITY_MISMATCH") return D_BOOT_IDENTITY_MISMATCH;
  if (code == "PROVISIONING_NOT_ARMED") return D_BOOT_NOT_ARMED;
  return D_BOOT_FAILED;
}

/**
 * POST /api/controllers/bootstrap over HTTPS (EC200U QHTTP, TLS with BOOTSTRAP_TLS_CA_FILE).
 * Needs an active PDP context. Returns true and stores credentials in NVS on 200.
 */
static bool bootstrap() {
  String imei = readImei(), mac = readMac(), iccid = readIccid();
  if (imei.length() != 15 || !mac.length()) { lastDiag = D_BOOT_IDENTIFIERS; Serial.println("diag 89: cannot read IMEI/MAC"); return false; }
  Serial.println("bootstrap: IMEI " + imei + " MAC " + mac + (iccid.length() ? " ICCID " + iccid : String(" (no ICCID)")) +
                 " board " BOARD_PROFILE_CODE " " BOARD_HW_REV);

  const String ssl = String(HTTP_SSL_CONTEXT);
  if (!sendAndWait("AT+QHTTPCFG=\"contextid\",1", "OK", 5000) ||
      !sendAndWait("AT+QHTTPCFG=\"requestheader\",1", "OK", 5000) ||
      !sendAndWait("AT+QHTTPCFG=\"responseheader\",0", "OK", 5000) ||
      !sendAndWait("AT+QHTTPCFG=\"sslctxid\"," + ssl, "OK", 5000) ||
      !sendAndWait("AT+QSSLCFG=\"sslversion\"," + ssl + ",3", "OK", 5000) ||
      !sendAndWait("AT+QSSLCFG=\"ciphersuite\"," + ssl + ",0xFFFF", "OK", 5000) ||
      !sendAndWait("AT+QSSLCFG=\"seclevel\"," + ssl + ",1", "OK", 5000) ||
      !sendAndWait("AT+QSSLCFG=\"cacert\"," + ssl + ",\"" BOOTSTRAP_TLS_CA_FILE "\"", "OK", 5000) ||
      !sendAndWait("AT+QSSLCFG=\"sni\"," + ssl + ",1", "OK", 5000)) {
    lastDiag = D_BOOT_FAILED; return false;
  }
  String url = String("https://") + BOOTSTRAP_HOST + ":" + String(BOOTSTRAP_PORT) + BOOTSTRAP_PATH;
  if (!sendAndWait("AT+QHTTPURL=" + String(url.length()) + ",80", "CONNECT", 10000)) { lastDiag = D_BOOT_FAILED; return false; }
  Modem.print(url);
  if (!sendAndWait("", "OK", 10000)) { lastDiag = D_BOOT_FAILED; return false; }

  String body = String("{\"imei\":\"") + imei + "\",\"macAddress\":\"" + mac + "\"" +
                (iccid.length() ? ",\"iccid\":\"" + iccid + "\"" : String("")) +
                ",\"boardProfileCode\":\"" BOARD_PROFILE_CODE "\",\"hardwareRevision\":\"" BOARD_HW_REV "\"" +
                ",\"pinoutHash\":\"" BOARD_PINOUT_HASH "\",\"firmwareVersion\":\"" FW_VERSION "\"}";
  String req = String("POST ") + BOOTSTRAP_PATH + " HTTP/1.1\r\nHost: " + BOOTSTRAP_HOST +
               "\r\nContent-Type: application/json\r\nX-Provisioning-Token: " PROVISIONING_TOKEN +
               "\r\nContent-Length: " + String(body.length()) + "\r\nConnection: close\r\n\r\n" + body;

  quietLog = true;   // nothing below is echoed to Serial (token in the request, password in the response)
  bool ok = sendAndWait("AT+QHTTPPOST=" + String(req.length()) + ",80,80", "CONNECT", 15000, true);
  if (ok) { Modem.print(req); ok = sendAndWait("", "+QHTTPPOST: ", 90000); }
  // +QHTTPPOST: <err>,<httpcode>,<content_length>
  int httpCode = 0;
  int at = lastResponse.indexOf("+QHTTPPOST: ");
  if (ok && at >= 0) {
    int c1 = lastResponse.indexOf(',', at);
    int err = lastResponse.substring(at + 12, c1 >= 0 ? c1 : at + 13).toInt();
    if (err == 0 && c1 >= 0) httpCode = lastResponse.substring(c1 + 1).toInt();
  }
  String resp = httpCode ? readHttpBody(20000) : String("");
  quietLog = false;
  pumpModem();

  if (httpCode == 200) {
    String id = jsonString(resp, "ctrlId"), pw = jsonString(resp, "mqttPassword");
    String host = jsonString(resp, "mqttHost"), apn = jsonString(resp, "apn");
    float port = 0;
    jsonNumber(resp, "mqttPort", port);
    if (!validCtrlId(id) || pw.length() < 16 || pw.length() > 64) { lastDiag = D_BOOT_FAILED; Serial.println("diag 80: bootstrap response invalid"); return false; }
    saveCredentials(id, pw, host, (uint16_t)port, apn);
    setIdentity(id, pw);
    if (host.length()) mqttHost = host;
    if (port > 0 && port < 65536) mqttPort = (uint16_t)port;
    if (apn.length()) cellApn = apn;
    Serial.println("bootstrap OK: provisioned as " + ctrlId + " (credentials stored in NVS)");
    lastDiag = D_OK;
    return true;
  }
  lastDiag = httpCode ? (Diag)bootstrapDiag(httpCode, resp) : D_BOOT_FAILED;
  String code = jsonString(resp, "code");
  Serial.printf("diag %u: bootstrap refused (HTTP %d %s)\n", lastDiag, httpCode, code.c_str());
  return false;
}
#endif

// ── Connection sequence ─────────────────────────────────────────────────────
static bool waitRegistered() {
  const uint32_t started = millis();
  while (millis() - started < REG_TIMEOUT_MS) {
    String r = query("AT+CEREG?", 3000);
    if (r.indexOf("+CEREG: 0,1") >= 0 || r.indexOf("+CEREG: 0,5") >= 0 ||
        r.indexOf("+CEREG: 2,1") >= 0 || r.indexOf("+CEREG: 2,5") >= 0) return true;
    for (uint8_t i = 0; i < 30; ++i) { pumpModem(); feedWdt(); delay(100); }
  }
  return false;
}

static void closeMqtt() {
  sendAndWait("AT+QMTDISC=" + String(MQTT_IDX), "OK", 3000);
  if (sendAndWait("AT+QMTCLOSE=" + String(MQTT_IDX), "OK", 5000)) sendAndWait("", "+QMTCLOSE: " + String(MQTT_IDX) + ",", 5000);
}

/** Modem, SIM, registration and PDP context (shared by bootstrap and MQTT). */
static bool bringUpNetwork() {
  if (!sendAndWait("AT", "OK", 3000)) { lastDiag = D_MODEM; return false; }
  sendAndWait("ATE0", "OK", 2000);                                   // no command echo (secrets!)
  if (!sendAndWait("AT+CPIN?", "+CPIN: READY", 5000)) { lastDiag = D_SIM; return false; }
  if (!waitRegistered()) { lastDiag = D_REG; return false; }
  readSignal();
  String ctx = query("AT+QIACT?", 3000);
  if (ctx.indexOf("+QIACT: 1,1,") < 0) {
    String apn = String("AT+QICSGP=1,1,\"") + cellApn + "\",\"" + CELL_APN_USER + "\",\"" + CELL_APN_PASS + "\",0";
    if (!sendAndWait(apn, "OK", 10000) || !sendAndWait("AT+QIACT=1", "OK", 75000)) { lastDiag = D_PDP; return false; }
  }
  return true;
}

static bool connectMqtt() {
  const String idx = String(MQTT_IDX);
  closeMqtt();
#if MQTT_USE_TLS
  const String ssl = String(MQTT_SSL_CONTEXT);
  if (!sendAndWait("AT+QSSLCFG=\"sslversion\"," + ssl + ",3", "OK", 5000) ||
      !sendAndWait("AT+QSSLCFG=\"ciphersuite\"," + ssl + ",0xFFFF", "OK", 5000) ||
      !sendAndWait("AT+QSSLCFG=\"seclevel\"," + ssl + ",1", "OK", 5000) ||
      !sendAndWait("AT+QSSLCFG=\"cacert\"," + ssl + ",\"" MQTT_TLS_CA_FILE "\"", "OK", 5000) ||
      !sendAndWait("AT+QSSLCFG=\"sni\"," + ssl + ",1", "OK", 5000) ||
      !sendAndWait("AT+QSSLCFG=\"ignorelocaltime\"," + ssl + ",1", "OK", 5000) ||
      !sendAndWait("AT+QMTCFG=\"ssl\"," + idx + ",1," + ssl, "OK", 5000)) { lastDiag = D_MQTT_OPEN; return false; }
#else
  sendAndWait("AT+QMTCFG=\"ssl\"," + idx + ",0", "OK", 5000);
#endif
  if (!sendAndWait("AT+QMTCFG=\"version\"," + idx + ",4", "OK", 5000) ||
      !sendAndWait("AT+QMTCFG=\"pdpcid\"," + idx + ",1", "OK", 5000) ||
      !sendAndWait("AT+QMTCFG=\"recv/mode\"," + idx + ",0,1", "OK", 5000) ||
      !sendAndWait("AT+QMTCFG=\"session\"," + idx + ",1", "OK", 5000) ||           // clean session: no replay
      !sendAndWait("AT+QMTCFG=\"keepalive\"," + idx + "," + String(MQTT_KEEPALIVE_S), "OK", 5000)) {
    lastDiag = D_MQTT_OPEN; return false;
  }
  // FW-04: last will, registered before QMTOPEN/QMTCONN. QoS 0, NOT retained (a retained "offline"
  // would outlive the reconnect), on the state topic the broker ACL already allows. A modem that
  // refuses it still connects: the platform then falls back to telemetry age (30 s).
  if (!sendAndWait("AT+QMTCFG=\"will\"," + idx + ",1,0,0,\"" + topicState + "\",\"offline\"", "OK", 5000)) {
    Serial.println("warning: MQTT last will not accepted by the modem; offline is detected from telemetry age");
  }

  if (!sendAndWait("AT+QMTOPEN=" + idx + ",\"" + mqttHost + "\"," + String(mqttPort), "OK", 10000) ||
      !sendAndWait("", "+QMTOPEN: " + idx + ",", 75000) ||
      lastResponse.indexOf("+QMTOPEN: " + idx + ",0") < 0) {
    Serial.println("diag 50: QMTOPEN failed (DNS/TLS/port/network)");
    lastDiag = D_MQTT_OPEN; return false;
  }

  String conn = "AT+QMTCONN=" + idx + ",\"" + ctrlId + "\",\"" + ctrlId + "\",\"" + mqttPass + "\"";
  if (!sendAndWait(conn, "OK", 10000, true) || !sendAndWait("", "+QMTCONN: " + idx + ",", 30000) ||
      lastResponse.indexOf("+QMTCONN: " + idx + ",0,0") < 0) {
    // ret_code 4 = bad username/password, 5 = not authorized (check credentials / broker ACL)
    bool authRefused = lastResponse.indexOf("+QMTCONN: " + idx + ",0,4") >= 0 || lastResponse.indexOf("+QMTCONN: " + idx + ",0,5") >= 0;
    if (authRefused) ++authRefusals;
    Serial.printf("diag 60: MQTT CONNECT refused or timed out%s\n", authRefused ? " (credentials refused)" : "");
    lastDiag = D_MQTT_CONN; return false;
  }
  authRefusals = 0;

  if (!sendAndWait(String("AT+QMTSUB=") + idx + ",1,\"" + topicCmd + "\",0", "OK", 10000) ||
      !sendAndWait("", "+QMTSUB: " + idx + ",1,", 30000) ||
      lastResponse.indexOf("+QMTSUB: " + idx + ",1,0") < 0) {
    Serial.println("diag 70: command subscription refused (broker ACL)");
    lastDiag = D_MQTT_SUB; return false;
  }
  lastDiag = D_OK;
  return true;
}

/** One connection attempt: network → (zero-touch) bootstrap when needed → MQTT. */
static bool connectAll() {
  if (!bringUpNetwork()) return false;
#if PROVISIONING_MODE == PROVISIONING_ZERO_TOUCH
  if (authRefusals >= AUTH_REFUSALS_BEFORE_REBOOTSTRAP) { eraseCredentials(); authRefusals = 0; }
  if (!haveCredentials() && !bootstrap()) return false;
#endif
  return connectMqtt();
}

static bool isBootstrapDiag(uint8_t d) { return d >= D_BOOT_FAILED && d <= D_BOOT_IDENTIFIERS; }

static void scheduleRetry() {
  ++consecutiveFails;
  if (isBootstrapDiag(lastDiag)) {
    // Bootstrap refusals need an operator (arm, reset, fix config.h): retry after ~60 s.
    uint32_t wait = BOOTSTRAP_RETRY_MS + esp_random() % 10000;
    nextAttemptAt = millis() + wait;
    Serial.printf("bootstrap not completed (diag %u); retry in %lu s\n", lastDiag, (unsigned long)(wait / 1000));
    return;
  }
  uint32_t jitter = esp_random() % (backoffMs / 4 + 1);
  nextAttemptAt = millis() + backoffMs + jitter;
  Serial.printf("connect failed (diag %u, attempt %u); retry in %lu s\n", lastDiag, consecutiveFails, (unsigned long)((backoffMs + jitter) / 1000));
  backoffMs = min(backoffMs * 2, BACKOFF_MAX_MS);
  if (consecutiveFails % MODEM_RESET_AFTER_FAILS == 0) {
    Serial.println("resetting modem (AT+CFUN=1,1)");
    sendAndWait("AT+CFUN=1,1", "OK", 10000);
  }
}

// ── Arduino entry points ────────────────────────────────────────────────────
void setup() {
  // Safe outputs FIRST, before anything that can fail or take time (OFF level per active-low flag).
  for (uint8_t i = 0; i < 4; ++i) { pinMode(DO_PINS[i], OUTPUT); digitalWrite(DO_PINS[i], DO_ACTIVE_LOW[i] ? HIGH : LOW); }
  for (uint8_t i = 0; i < 2; ++i) dacWrite(AO_PINS[i], 0);
  for (uint8_t i = 0; i < 4; ++i) pinMode(DI_PINS[i], DI_PULL[i] == DI_PULL_UP ? INPUT_PULLUP : DI_PULL[i] == DI_PULL_DOWN ? INPUT_PULLDOWN : INPUT);
  for (uint8_t i = 0; i < 2; ++i) { pinMode(AI_PINS[i], INPUT); analogSetPinAttenuation(AI_PINS[i], ADC_11db); }
#if MODEM_PWRKEY_PIN >= 0
  pinMode(MODEM_PWRKEY_PIN, OUTPUT);
  digitalWrite(MODEM_PWRKEY_PIN, LOW);
#endif

  Serial.begin(115200);
  Modem.begin(MODEM_BAUD, SERIAL_8N1, MODEM_RX_PIN, MODEM_TX_PIN);

#if ESP_ARDUINO_VERSION_MAJOR >= 3
  esp_task_wdt_config_t wdt = { .timeout_ms = WDT_TIMEOUT_S * 1000, .idle_core_mask = 0, .trigger_panic = true };
  if (esp_task_wdt_reconfigure(&wdt) != ESP_OK) esp_task_wdt_init(&wdt);
#else
  esp_task_wdt_init(WDT_TIMEOUT_S, true);
#endif
  esp_task_wdt_add(NULL);

  Serial.println("\nSpaceIoT 4G I/O controller " FW_VERSION " board " BOARD_PROFILE_CODE " " BOARD_HW_REV);
#if PROVISIONING_MODE == PROVISIONING_MANUAL
  setIdentity(CTRL_ID, CTRL_MQTT_PASSWORD);
  Serial.println("manual provisioning, id " + ctrlId);
#else
  loadStoredCredentials();
#endif
  linkLostAt = millis();
  nextAttemptAt = millis() + 3000;   // let the modem boot
}

void loop() {
  feedWdt();
  pumpModem();

  if (!mqttReady) {
    if (linkLostAt == 0) linkLostAt = millis();
    if (FAILSAFE_AFTER_S > 0 && !failsafeApplied && millis() - linkLostAt > (uint32_t)FAILSAFE_AFTER_S * 1000UL) {
      Serial.println("fail-safe: link lost, outputs to safe state");
      allOutputsSafe();
      failsafeApplied = true;
    }
    if ((int32_t)(millis() - nextAttemptAt) >= 0) {
      if (connectAll()) {
        mqttReady = true;
        consecutiveFails = 0;
        backoffMs = BACKOFF_MIN_MS;
        linkLostAt = 0;
        failsafeApplied = false;
        telemetryDirty = true;   // publish current status immediately
        Serial.println("MQTT connected and subscribed");
      } else {
        scheduleRetry();
      }
    }
    delay(10);
    return;
  }

  // Publish queued ACKs first (outside any AT wait).
  while (ackCount > 0 && mqttReady) {
    PendingAck a = ackQueue[0];
    for (uint8_t i = 1; i < ackCount; ++i) ackQueue[i - 1] = ackQueue[i];
    --ackCount;
    String body = String("{\"id\":\"") + a.id + "\",\"st\":\"" + (a.ok ? "ok" : "rejected") + "\"";
    if (a.code[0]) body += String(",\"code\":\"") + a.code + "\"";
    body += "}";
    if (!publish(topicAck, body)) { mqttReady = false; nextAttemptAt = millis() + BACKOFF_MIN_MS; return; }
  }

  static uint32_t lastTelemetry = 0, lastSignal = 0;
  if (millis() - lastSignal > SIGNAL_INTERVAL_MS) { lastSignal = millis(); readSignal(); }
  if (!telemetryDirty && millis() - lastTelemetry < TELEMETRY_INTERVAL_MS) return;
  lastTelemetry = millis();
  telemetryDirty = false;
  sampleInputs();
  if (!publish(topicState, buildTelemetry())) {
    Serial.println("telemetry publish failed; reconnecting");
    mqttReady = false;
    nextAttemptAt = millis() + BACKOFF_MIN_MS;
  }
}

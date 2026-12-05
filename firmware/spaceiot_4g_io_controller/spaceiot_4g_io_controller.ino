/*
  SpaceIoT 4G I/O controller firmware — protocol v2
  Hardware: ESP32 DevKit + Quectel EC200U (UART2), 4 DI / 4 DO / 2 AI / 2 AO
  Derived from the prototype All_IOs_inputs_working.ino (same pins, same telemetry fields).

  MQTT (per-controller identity, see docs/controllers-4g.md):
    client ID = username = CTRL_ID, password = one-time password issued by SpaceIoT
    publish   controllers/<CTRL_ID>/state  {"di":[..4],"do":[..4],"ai_v":[..2],"ao_v":[..2],
                                            "uptime_s":N,"fw":"..","proto":2,"csq":N,"rssi_dbm":N,
                                            "op":"<operator>","vbat_mv":N}   (op/vbat_mv when known)
    publish   controllers/<CTRL_ID>/ack    {"id":"<commandId>","st":"ok"|"rejected","code":"..."}
    subscribe controllers/<CTRL_ID>/cmd    {"id":"<commandId>","ch":"DO1".."AO2","v":<number>}

  Safety:
    - All outputs are driven LOW / 0 V before the modem is touched, on every boot.
    - Commands are applied only from the authorized command topic, only with a well-formed
      command ID, only for known channels and in-range values; anything else is rejected (ACK).
    - A repeated command ID is never applied twice.
    - Clean MQTT session, QoS 0 subscription: the broker never replays old commands on reconnect.
    - Optional fail-safe (FAILSAFE_AFTER_S) drives outputs to safe state after link loss.
    - The MQTT password is never printed (modem echo off + masked logging).
*/
#include <Arduino.h>
#include <esp_task_wdt.h>
#include <esp_timer.h>

#if __has_include("config.h")
#include "config.h"
#else
#error "Copy config.example.h to config.h and fill in this controller's values (see docs/controllers-4g.md)."
#endif

#define FW_VERSION "spaceiot-4gio-2.1.0"
#define PROTO_VERSION 2

constexpr bool hasPlaceholder(const char *s) {
  return *s == 0 ? false
    : (s[0] == 'R' && s[1] == 'E' && s[2] == 'P' && s[3] == 'L' && s[4] == 'A' && s[5] == 'C' && s[6] == 'E') || hasPlaceholder(s + 1);
}
static_assert(!hasPlaceholder(CTRL_ID) && !hasPlaceholder(CTRL_MQTT_PASSWORD) && !hasPlaceholder(MQTT_HOST),
              "config.h still contains REPLACE placeholders");
static_assert(sizeof(CTRL_ID) == 21, "CTRL_ID must be the MQTT identity: c4g- followed by 16 hex characters");

// ── Pins (prototype map) ────────────────────────────────────────────────────
static const uint8_t DI_PINS[4] = {32, 33, 36, 39};
static const uint8_t DO_PINS[4] = {18, 19, 21, 22};
static const uint8_t AI_PINS[2] = {34, 35};
static const uint8_t AO_PINS[2] = {25, 26};
static const float AO_FULL_SCALE_V = 3.3f;

// ── Timing ──────────────────────────────────────────────────────────────────
static const uint32_t WDT_TIMEOUT_S = 150;           // longest single AT wait is 75 s; WDT fed inside waits
static const uint32_t TELEMETRY_INTERVAL_MS = 2000;
static const uint32_t SIGNAL_INTERVAL_MS = 30000;
static const uint32_t REG_TIMEOUT_MS = 180000;       // network registration budget per attempt
static const uint32_t BACKOFF_MIN_MS = 5000;
static const uint32_t BACKOFF_MAX_MS = 300000;
static const uint8_t MODEM_RESET_AFTER_FAILS = 6;
static const uint8_t MQTT_IDX = 0;

static const char TOPIC_STATE[] = "controllers/" CTRL_ID "/state";
static const char TOPIC_CMD[] = "controllers/" CTRL_ID "/cmd";
static const char TOPIC_ACK[] = "controllers/" CTRL_ID "/ack";

HardwareSerial Modem(2);

// ── State ───────────────────────────────────────────────────────────────────
static bool diState[4], doState[4];
static float aiVoltage[2], aoSetpoint[2];
static int csq = 99;
static String operatorName;          // from AT+COPS?; empty = not reported
static int supplyMv = 0;             // from AT+CBC; 0 = not reported
static bool mqttReady = false;
static bool telemetryDirty = true;
static uint16_t msgId = 1;
static String rxLine, lastResponse;
static uint32_t nextAttemptAt = 0, backoffMs = BACKOFF_MIN_MS, linkLostAt = 0;
static uint8_t consecutiveFails = 0;
static bool failsafeApplied = false;

// Command IDs already applied (never apply the same ID twice).
static char recentIds[8][37];
static uint8_t recentIdx = 0;

// ACKs are queued from the URC handler and published from loop() (never nested inside an AT wait).
struct PendingAck { char id[37]; bool ok; char code[24]; };
static PendingAck ackQueue[4];
static uint8_t ackCount = 0;

enum Diag : uint8_t { D_OK = 0, D_MODEM = 10, D_SIM = 20, D_REG = 30, D_PDP = 40, D_MQTT_OPEN = 50, D_MQTT_CONN = 60, D_MQTT_SUB = 70 };
static Diag lastDiag = D_OK;

static uint64_t uptimeSeconds() { return (uint64_t)(esp_timer_get_time() / 1000000ULL); } // no 49-day wrap
static void feedWdt() { esp_task_wdt_reset(); }

// ── Modem I/O ───────────────────────────────────────────────────────────────
static void handleUrc(const String &line);

static void consumeModemChar(char c) {
  if (c == '\r') return;
  if (c == '\n') {
    if (rxLine.length()) {
      if (rxLine.indexOf("QMTCONN=") < 0) Serial.println(rxLine);   // never log a connect line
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

/** Send an AT command and wait (bounded) for `wanted`. URCs keep being handled; WDT is fed. */
static bool sendAndWait(const String &cmd, const String &wanted, uint32_t timeoutMs, bool secret = false) {
  lastResponse = "";
  if (cmd.length()) {
    Serial.print(">> ");
    Serial.println(secret ? String("AT+QMTCONN=<redacted>") : cmd);
    Modem.print(cmd);
    Modem.print("\r\n");
  }
  const uint32_t started = millis();
  while (millis() - started < timeoutMs) {
    while (Modem.available()) {
      char c = (char)Modem.read();
      consumeModemChar(c);
      if (lastResponse.length() < 1024) lastResponse += c;
      int at = lastResponse.indexOf(wanted);
      if (at >= 0) {
        if (!wanted.endsWith(",")) return true;                       // exact token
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
  digitalWrite(DO_PINS[ch], on ? HIGH : LOW);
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
  if (!line.startsWith("+QMTRECV:")) return;
  String marker = String("\"") + TOPIC_CMD + "\",";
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
  for (uint8_t i = 0; i < 4; ++i) diState[i] = digitalRead(DI_PINS[i]) == HIGH;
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

static bool publish(const char *topic, const String &payload) {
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

static bool connectAll() {
  const String idx = String(MQTT_IDX);
  if (!sendAndWait("AT", "OK", 3000)) { lastDiag = D_MODEM; return false; }
  sendAndWait("ATE0", "OK", 2000);                                   // no command echo (password!)
  if (!sendAndWait("AT+CPIN?", "+CPIN: READY", 5000)) { lastDiag = D_SIM; return false; }
  if (!waitRegistered()) { lastDiag = D_REG; return false; }
  readSignal();

  String ctx = query("AT+QIACT?", 3000);
  if (ctx.indexOf("+QIACT: 1,1,") < 0) {
    String apn = String("AT+QICSGP=1,1,\"") + CELL_APN + "\",\"" + CELL_APN_USER + "\",\"" + CELL_APN_PASS + "\",0";
    if (!sendAndWait(apn, "OK", 10000) || !sendAndWait("AT+QIACT=1", "OK", 75000)) { lastDiag = D_PDP; return false; }
  }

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

  if (!sendAndWait("AT+QMTOPEN=" + idx + ",\"" MQTT_HOST "\"," + String(MQTT_PORT), "OK", 10000) ||
      !sendAndWait("", "+QMTOPEN: " + idx + ",", 75000) ||
      lastResponse.indexOf("+QMTOPEN: " + idx + ",0") < 0) {
    Serial.println("diag 50: QMTOPEN failed (DNS/TLS/port/network)");
    lastDiag = D_MQTT_OPEN; return false;
  }

  String conn = "AT+QMTCONN=" + idx + ",\"" CTRL_ID "\",\"" CTRL_ID "\",\"" CTRL_MQTT_PASSWORD "\"";
  if (!sendAndWait(conn, "OK", 10000, true) || !sendAndWait("", "+QMTCONN: " + idx + ",", 30000) ||
      lastResponse.indexOf("+QMTCONN: " + idx + ",0,0") < 0) {
    // ret_code 4 = bad username/password, 5 = not authorized (check credentials / broker ACL)
    Serial.println("diag 60: MQTT CONNECT refused or timed out");
    lastDiag = D_MQTT_CONN; return false;
  }

  if (!sendAndWait(String("AT+QMTSUB=") + idx + ",1,\"" + TOPIC_CMD + "\",0", "OK", 10000) ||
      !sendAndWait("", "+QMTSUB: " + idx + ",1,", 30000) ||
      lastResponse.indexOf("+QMTSUB: " + idx + ",1,0") < 0) {
    Serial.println("diag 70: command subscription refused (broker ACL)");
    lastDiag = D_MQTT_SUB; return false;
  }
  lastDiag = D_OK;
  return true;
}

static void scheduleRetry() {
  ++consecutiveFails;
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
  // Safe outputs FIRST, before anything that can fail or take time.
  for (uint8_t i = 0; i < 4; ++i) { pinMode(DO_PINS[i], OUTPUT); digitalWrite(DO_PINS[i], LOW); }
  for (uint8_t i = 0; i < 2; ++i) dacWrite(AO_PINS[i], 0);
  for (uint8_t i = 0; i < 4; ++i) pinMode(DI_PINS[i], (DI_PINS[i] == 36 || DI_PINS[i] == 39) ? INPUT : INPUT_PULLDOWN);
  for (uint8_t i = 0; i < 2; ++i) { pinMode(AI_PINS[i], INPUT); analogSetPinAttenuation(AI_PINS[i], ADC_11db); }

  Serial.begin(115200);
  Modem.begin(MODEM_BAUD, SERIAL_8N1, MODEM_RX_PIN, MODEM_TX_PIN);

#if ESP_ARDUINO_VERSION_MAJOR >= 3
  esp_task_wdt_config_t wdt = { .timeout_ms = WDT_TIMEOUT_S * 1000, .idle_core_mask = 0, .trigger_panic = true };
  if (esp_task_wdt_reconfigure(&wdt) != ESP_OK) esp_task_wdt_init(&wdt);
#else
  esp_task_wdt_init(WDT_TIMEOUT_S, true);
#endif
  esp_task_wdt_add(NULL);

  Serial.println("\nSpaceIoT 4G I/O controller " FW_VERSION " id " CTRL_ID);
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
    if (!publish(TOPIC_ACK, body)) { mqttReady = false; nextAttemptAt = millis() + BACKOFF_MIN_MS; return; }
  }

  static uint32_t lastTelemetry = 0, lastSignal = 0;
  if (millis() - lastSignal > SIGNAL_INTERVAL_MS) { lastSignal = millis(); readSignal(); }
  if (!telemetryDirty && millis() - lastTelemetry < TELEMETRY_INTERVAL_MS) return;
  lastTelemetry = millis();
  telemetryDirty = false;
  sampleInputs();
  if (!publish(TOPIC_STATE, buildTelemetry())) {
    Serial.println("telemetry publish failed; reconnecting");
    mqttReady = false;
    nextAttemptAt = millis() + BACKOFF_MIN_MS;
  }
}

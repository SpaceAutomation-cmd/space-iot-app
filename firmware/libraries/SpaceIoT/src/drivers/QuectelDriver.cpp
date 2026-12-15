#define SPACEIOT_LIBRARY_SOURCE 1
#include "QuectelDriver.h"

namespace {
const uint8_t kMqtt = 0;       // QMT client index
const uint8_t kPdp = 1;        // PDP context id

/** Printable ASCII without spaces, quotes, backslashes or CR/LF (host names, paths, header values). */
bool safeToken(const char* s, bool allowSpace) {
  if (!s || !*s) return false;
  for (; *s; ++s) {
    unsigned char c = (unsigned char)*s;
    if (c < 0x20 || c >= 0x7f || c == '"' || c == '\\' || (!allowSpace && c == ' ')) return false;
  }
  return true;
}

size_t decimalLen(uint32_t v) {
  size_t n = 1;
  while (v >= 10) { v /= 10; ++n; }
  return n;
}

void writeDecimal(AtTransport& at, uint32_t v) {
  char buf[11];
  uint8_t n = 0;
  do { buf[sizeof(buf) - 1 - n++] = (char)('0' + v % 10); v /= 10; } while (v && n < sizeof(buf));
  at.writeRaw(buf + sizeof(buf) - n, n);
}

void writeP(AtTransport& at, SPACEIOT_FLASH_STR s) {
  char chunk[24];
  const char* p = reinterpret_cast<const char*>(s);
  size_t i = 0;
  for (;;) {
    size_t n = 0;
    char c;
    while (n < sizeof(chunk) && (c = (char)pgm_read_byte(p + i)) != 0) { chunk[n++] = c; ++i; }
    at.writeRaw(chunk, n);
    if (n < sizeof(chunk)) return;
  }
}

void writeS(AtTransport& at, const char* s) { at.writeRaw(s, strlen(s)); }
}  // namespace

QuectelDriver::QuectelDriver(AtTransport& at, QuectelModel model)
    : at_(at), model_(model), mqttUp_(false), verified_(false), msgId_(0), handler_(nullptr), handlerCtx_(nullptr) {
  at_.setUrcHandler(&QuectelDriver::onUrc, this);
}

// ── Modem ─────────────────────────────────────────────────────────────────────

int QuectelDriver::begin() {
  int r = SPACEIOT_ERR_TIMEOUT;
  for (uint8_t i = 0; i < 10 && r != SPACEIOT_OK; ++i) r = at_.start(F("AT")).exec(500);
  if (r != SPACEIOT_OK) return r;
  if ((r = at_.start(F("ATE0")).exec(2000)) != SPACEIOT_OK) return r;  // no echo: secrets never come back
  at_.start(F("AT+CMEE=1")).exec(2000);                                // numeric +CME ERROR (optional)
  verified_ = false;
  if (at_.start(F("AT+CGMM")).exec(2000) == SPACEIOT_OK) {
    const char* m = at_.response();
    switch (model_) {
      case QUECTEL_EC200U_CN: verified_ = strstr(m, "EC200U") != nullptr; break;
      case QUECTEL_EC200A: verified_ = strstr(m, "EC200A") != nullptr; break;
      case QUECTEL_EC25: verified_ = strstr(m, "EC25") != nullptr; break;
      case QUECTEL_EG25_G: verified_ = strstr(m, "EG25") != nullptr; break;
    }
  }
  return SPACEIOT_OK;
}

int QuectelDriver::powerOn(int pwrKeyPin, int statusPin) {
  if (statusPin >= 0) pinMode((uint8_t)statusPin, INPUT);
  if (statusPin >= 0 && digitalRead((uint8_t)statusPin) == HIGH) return begin();  // already on
  if (pwrKeyPin >= 0) {
    // PWRKEY through an NPN transistor (HIGH = key pressed): ≥ 500 ms starts all four models.
    pinMode((uint8_t)pwrKeyPin, OUTPUT);
    digitalWrite((uint8_t)pwrKeyPin, HIGH);
    spaceiot::sleepMs(700);
    digitalWrite((uint8_t)pwrKeyPin, LOW);
  }
  const uint32_t start = spaceiot::nowMs();
  while ((uint32_t)(spaceiot::nowMs() - start) < 20000) {
    if (statusPin < 0 || digitalRead((uint8_t)statusPin) == HIGH) {
      if (begin() == SPACEIOT_OK) return SPACEIOT_OK;
    }
    spaceiot::sleepMs(500);
  }
  return SPACEIOT_ERR_TIMEOUT;
}

bool QuectelDriver::registered(SPACEIOT_FLASH_STR query, SPACEIOT_FLASH_STR prefix) {
  int32_t stat = 0;
  // +CEREG: <n>,<stat>[,...]  — 1 = home, 5 = roaming
  return at_.start(query).exec(3000, prefix) == SPACEIOT_OK && AtTransport::field(at_.response(), 1, &stat) && (stat == 1 || stat == 5);
}

int QuectelDriver::waitForNetwork(const char* apn, const char* user, const char* pass, uint32_t timeoutMs) {
  if (!apn || !safeToken(apn, false) || (user && *user && !safeToken(user, true)) || (pass && *pass && !safeToken(pass, true))) return SPACEIOT_ERR_INVALID_ARG;
  const uint32_t start = spaceiot::nowMs();
  // SIM (the SIM can take a few seconds after power-on).
  bool simReady = false;
  while (!simReady && (uint32_t)(spaceiot::nowMs() - start) < timeoutMs) {
    if (at_.start(F("AT+CPIN?")).exec(5000, F("+CPIN:")) == SPACEIOT_OK && strstr(at_.response(), "READY")) simReady = true;
    else spaceiot::sleepMs(1000);
  }
  if (!simReady) return SPACEIOT_ERR_NO_SIM;
  // Registration: LTE (CEREG); EC25 / EG25-G may also register on 3G (CGREG).
  bool reg = false;
  while (!reg && (uint32_t)(spaceiot::nowMs() - start) < timeoutMs) {
    reg = registered(F("AT+CEREG?"), F("+CEREG:")) || (accepts3g() && registered(F("AT+CGREG?"), F("+CGREG:")));
    if (!reg) spaceiot::sleepMs(1000);
  }
  if (!reg) return SPACEIOT_ERR_NO_NETWORK;
  // PDP context 1: reuse it when already active (+QIACT: 1,1,...).
  if (at_.start(F("AT+QIACT?")).exec(5000, F("+QIACT: 1,1")) == SPACEIOT_OK && at_.response()[0]) return SPACEIOT_OK;
  const bool auth = user && *user;
  at_.start(F("AT+QICSGP=")).addUInt(kPdp).add(F(",1,")).addQuoted(apn).add(F(",")).addQuoted(auth ? user : "")
      .add(F(",")).addQuoted(auth && pass ? pass : "").add(auth ? F(",3") : F(",0"));  // 3 = PAP or CHAP
  int r = at_.exec(10000);
  if (r != SPACEIOT_OK) return r == SPACEIOT_ERR_INVALID_ARG ? r : SPACEIOT_ERR_NO_NETWORK;
  r = at_.start(F("AT+QIACT=")).addUInt(kPdp).exec(150000);  // up to 150 s per the AT manual
  return r == SPACEIOT_OK ? SPACEIOT_OK : SPACEIOT_ERR_NO_NETWORK;
}

int QuectelDriver::getImei(char* out, size_t cap) {
  if (!out || cap < 16) return SPACEIOT_ERR_INVALID_ARG;
  int r = at_.start(F("AT+GSN")).exec(3000);
  if (r != SPACEIOT_OK) return r;
  const char* p = at_.response();
  size_t n = 0;
  while (p[n] >= '0' && p[n] <= '9' && n < 15) { out[n] = p[n]; ++n; }
  out[n] = 0;
  return n == 15 && p[n] == 0 ? SPACEIOT_OK : SPACEIOT_ERR_AT;
}

int QuectelDriver::getIccid(char* out, size_t cap) {
  if (!out || cap < 23) return SPACEIOT_ERR_INVALID_ARG;
  int r = at_.start(F("AT+QCCID")).exec(3000, F("+QCCID:"));
  if (r != SPACEIOT_OK) return r;
  const char* p = strchr(at_.response(), ':');
  if (!p) return SPACEIOT_ERR_AT;
  ++p;
  while (*p == ' ') ++p;
  size_t n = 0;
  for (; *p && n < 22; ++p) {
    if (*p >= '0' && *p <= '9') out[n++] = *p;
    else if (*p == 'F' || *p == 'f') continue;  // padding nibble
    else break;
  }
  out[n] = 0;
  return n >= 18 ? SPACEIOT_OK : SPACEIOT_ERR_NO_SIM;
}

int QuectelDriver::getSignalDbm(int16_t* dbm) {
  int32_t rssi = 99;
  int r = at_.start(F("AT+CSQ")).exec(3000, F("+CSQ:"));
  if (r != SPACEIOT_OK) return r;
  if (!AtTransport::field(at_.response(), 0, &rssi) || rssi < 0 || rssi > 31) return SPACEIOT_ERR_NO_NETWORK;
  if (dbm) *dbm = (int16_t)(-113 + 2 * rssi);
  return SPACEIOT_OK;
}

int QuectelDriver::configureTls(uint8_t ctx, const char* caFile) {
  if (!caFile || !safeToken(caFile, false) || ctx > 5) return SPACEIOT_ERR_INVALID_ARG;
  if (at_.start(F("AT+QSSLCFG=\"sslversion\",")).addUInt(ctx).add(F(",3")).exec(5000) != SPACEIOT_OK ||       // TLS 1.2
      at_.start(F("AT+QSSLCFG=\"ciphersuite\",")).addUInt(ctx).add(F(",0xFFFF")).exec(5000) != SPACEIOT_OK ||
      at_.start(F("AT+QSSLCFG=\"seclevel\",")).addUInt(ctx).add(F(",1")).exec(5000) != SPACEIOT_OK ||          // verify the server
      at_.start(F("AT+QSSLCFG=\"cacert\",")).addUInt(ctx).add(F(",")).addQuoted(caFile).exec(5000) != SPACEIOT_OK) {
    return SPACEIOT_ERR_TLS;
  }
  // SNI and "ignore the module's clock" are needed by most brokers; older firmware may lack them.
  at_.start(F("AT+QSSLCFG=\"sni\",")).addUInt(ctx).add(F(",1")).exec(5000);
  at_.start(F("AT+QSSLCFG=\"ignorelocaltime\",")).addUInt(ctx).add(F(",1")).exec(5000);
  return SPACEIOT_OK;
}

int QuectelDriver::resultCode(SPACEIOT_FLASH_STR prefix, uint32_t timeoutMs, uint8_t fieldIndex, int32_t* value) {
  int r = at_.waitFor(prefix, timeoutMs);
  if (r != SPACEIOT_OK) return r;
  return AtTransport::field(at_.response(), fieldIndex, value) ? SPACEIOT_OK : SPACEIOT_ERR_AT;
}

// ── HTTPS (zero-touch bootstrap) ──────────────────────────────────────────────

int QuectelDriver::httpPostJson(const char* host, uint16_t port, const char* path, uint8_t ctx,
                                const char* headerName, const char* headerValue, const char* body,
                                char* response, size_t responseCap, SpaceIoTHttpResult* result) {
  if (result) { result->status = 0; result->bodyLen = 0; result->truncated = false; }
  if (!safeToken(host, false) || !safeToken(path, false) || path[0] != '/' || !body || !response || responseCap < 2) return SPACEIOT_ERR_INVALID_ARG;
  if (headerName && (!safeToken(headerName, false) || !safeToken(headerValue, true))) return SPACEIOT_ERR_INVALID_ARG;  // no header injection
  if (at_.start(F("AT+QHTTPCFG=\"contextid\",")).addUInt(kPdp).exec(5000) != SPACEIOT_OK ||
      at_.start(F("AT+QHTTPCFG=\"requestheader\",1")).exec(5000) != SPACEIOT_OK ||    // we send the whole request (custom header)
      at_.start(F("AT+QHTTPCFG=\"responseheader\",0")).exec(5000) != SPACEIOT_OK ||
      at_.start(F("AT+QHTTPCFG=\"sslctxid\",")).addUInt(ctx).exec(5000) != SPACEIOT_OK) {
    return SPACEIOT_ERR_HTTP;
  }
  // URL: https://host:port/path
  const size_t urlLen = 8 + strlen(host) + 1 + decimalLen(port) + strlen(path);
  if (at_.start(F("AT+QHTTPURL=")).addUInt(urlLen).add(F(",80")).execUntil(10000, F("CONNECT")) != SPACEIOT_OK) return SPACEIOT_ERR_HTTP;
  writeP(at_, F("https://"));
  writeS(at_, host);
  at_.writeRaw(":", 1);
  writeDecimal(at_, port);
  writeS(at_, path);
  if (at_.waitOk(10000) != SPACEIOT_OK) return SPACEIOT_ERR_HTTP;

  // Request = headers + body, streamed (never assembled in RAM).
  const size_t bodyLen = strlen(body);
  size_t reqLen = 5 + strlen(path) + 17 + strlen(host) + 2 + 32 + 16 + decimalLen(bodyLen) + 2 + 21 + bodyLen;
  if (headerName) reqLen += strlen(headerName) + 2 + strlen(headerValue) + 2;
  if (at_.start(F("AT+QHTTPPOST=")).addUInt(reqLen).add(F(",80,80")).execUntil(15000, F("CONNECT")) != SPACEIOT_OK) return SPACEIOT_ERR_HTTP;
  writeP(at_, F("POST "));                              // 5
  writeS(at_, path);
  writeP(at_, F(" HTTP/1.1\r\nHost: "));                // 17
  writeS(at_, host);
  writeP(at_, F("\r\n"));                               // 2
  writeP(at_, F("Content-Type: application/json\r\n"));  // 32
  if (headerName) {
    writeS(at_, headerName);
    writeP(at_, F(": "));
    writeS(at_, headerValue);
    writeP(at_, F("\r\n"));
  }
  writeP(at_, F("Content-Length: "));                   // 16
  writeDecimal(at_, bodyLen);
  writeP(at_, F("\r\n"));                               // 2
  writeP(at_, F("Connection: close\r\n\r\n"));          // 21
  at_.writeRaw(body, bodyLen);                          // `response` may alias `body`: not read after this
  int32_t err = -1, status = 0;
  // +QHTTPPOST: <err>,<httpcode>,<content_length>
  if (resultCode(F("+QHTTPPOST:"), 90000, 0, &err) != SPACEIOT_OK || err != 0) return SPACEIOT_ERR_HTTP;
  AtTransport::field(at_.response(), 1, &status);
  if (result) result->status = (int)status;
  response[0] = 0;
  if (at_.start(F("AT+QHTTPREAD=80")).execUntil(10000, F("CONNECT")) == SPACEIOT_OK) {
    size_t n = 0;
    bool cut = false;
    int r = at_.readRawUntilOk(response, responseCap, &n, &cut, 80000);
    at_.waitFor(F("+QHTTPREAD:"), 5000);
    if (r != SPACEIOT_OK && r != SPACEIOT_ERR_OVERFLOW) return SPACEIOT_ERR_HTTP;
    if (result) { result->bodyLen = n; result->truncated = cut; }
  }
  return SPACEIOT_OK;
}

// ── MQTT ──────────────────────────────────────────────────────────────────────

uint16_t QuectelDriver::nextMsgId() {
  if (++msgId_ == 0) msgId_ = 1;  // 1–65535 (0 is reserved for QoS 0)
  return msgId_;
}

int QuectelDriver::mqttConnect(const SpaceIoTMqttOptions& o) {
  if (!safeToken(o.host, false) || !safeToken(o.clientId, false) || (o.username && !safeToken(o.username, false)) ||
      (o.password && !safeToken(o.password, false)) || (o.willTopic && (!safeToken(o.willTopic, false) || !safeToken(o.willMessage, true))) ||
      o.willQos > 2 || o.port == 0) {
    return SPACEIOT_ERR_INVALID_ARG;
  }
  mqttUp_ = false;
  at_.start(F("AT+QMTDISC=")).addUInt(kMqtt).exec(3000);  // a stale session from before a reset
  at_.start(F("AT+QMTCLOSE=")).addUInt(kMqtt).exec(5000);
  if (o.useTls) {
    if (at_.start(F("AT+QMTCFG=\"ssl\",")).addUInt(kMqtt).add(F(",1,")).addUInt(o.sslContext).exec(5000) != SPACEIOT_OK) return SPACEIOT_ERR_TLS;
  } else {
    at_.start(F("AT+QMTCFG=\"ssl\",")).addUInt(kMqtt).add(F(",0")).exec(5000);
  }
  if (at_.start(F("AT+QMTCFG=\"version\",")).addUInt(kMqtt).add(F(",4")).exec(5000) != SPACEIOT_OK ||        // MQTT 3.1.1
      at_.start(F("AT+QMTCFG=\"pdpcid\",")).addUInt(kMqtt).add(F(",")).addUInt(kPdp).exec(5000) != SPACEIOT_OK ||
      at_.start(F("AT+QMTCFG=\"recv/mode\",")).addUInt(kMqtt).add(F(",0,1")).exec(5000) != SPACEIOT_OK ||   // payload + length in the URC
      at_.start(F("AT+QMTCFG=\"session\",")).addUInt(kMqtt).add(F(",1")).exec(5000) != SPACEIOT_OK ||       // clean session: no command replay
      at_.start(F("AT+QMTCFG=\"keepalive\",")).addUInt(kMqtt).add(F(",")).addUInt(o.keepAliveS ? o.keepAliveS : 60).exec(5000) != SPACEIOT_OK) {
    return SPACEIOT_ERR_MQTT;
  }
  if (o.willTopic) {
    // Registered before QMTOPEN; a module that refuses it still connects (offline is then seen from telemetry age).
    at_.start(F("AT+QMTCFG=\"will\",")).addUInt(kMqtt).add(F(",1,")).addUInt(o.willQos).add(F(",")).addUInt(o.willRetain ? 1 : 0)
        .add(F(",")).addQuoted(o.willTopic).add(F(",")).addQuoted(o.willMessage).exec(5000);
  }
  int32_t res = -1;
  if (at_.start(F("AT+QMTOPEN=")).addUInt(kMqtt).add(F(",")).addQuoted(o.host).add(F(",")).addUInt(o.port).exec(10000) != SPACEIOT_OK ||
      resultCode(F("+QMTOPEN:"), 75000, 1, &res) != SPACEIOT_OK || res != 0) {
    return SPACEIOT_ERR_MQTT;  // +QMTOPEN: 0,<result>: socket / PDP / DNS / TLS handshake failure
  }
  at_.start(F("AT+QMTCONN=")).addUInt(kMqtt).add(F(",")).addQuoted(o.clientId);
  if (o.username) at_.add(F(",")).addQuoted(o.username).add(F(",")).addQuoted(o.password ? o.password : "");
  int32_t result = -1, ret = -1;
  if (at_.exec(10000) != SPACEIOT_OK || resultCode(F("+QMTCONN:"), 30000, 1, &result) != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  AtTransport::field(at_.response(), 2, &ret);
  if (result != 0 || ret != 0) return (ret == 4 || ret == 5) ? SPACEIOT_ERR_MQTT_AUTH : SPACEIOT_ERR_MQTT;  // 4 bad credentials, 5 not authorized
  mqttUp_ = true;
  return SPACEIOT_OK;
}

int QuectelDriver::mqttPublish(const char* topic, const char* payload, size_t len, uint8_t qos, bool retain) {
  if (!mqttUp_) return SPACEIOT_ERR_NOT_CONNECTED;
  if (!safeToken(topic, false) || (!payload && len) || qos > 1 || len > 1024) return SPACEIOT_ERR_INVALID_ARG;
  const uint16_t id = qos ? nextMsgId() : 0;
  if (at_.start(F("AT+QMTPUBEX=")).addUInt(kMqtt).add(F(",")).addUInt(id).add(F(",")).addUInt(qos).add(F(",")).addUInt(retain ? 1 : 0)
          .add(F(",")).addQuoted(topic).add(F(",")).addUInt(len).execPrompt(10000) != SPACEIOT_OK) {
    return SPACEIOT_ERR_MQTT;
  }
  at_.writeRaw(payload, len);
  int32_t result = -1;
  // +QMTPUBEX: <idx>,<msgid>,<result>  (0 sent / acknowledged, 1 retransmitting, 2 failed)
  if (resultCode(F("+QMTPUBEX:"), 20000, 2, &result) != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  return result == 0 || result == 1 ? SPACEIOT_OK : SPACEIOT_ERR_MQTT;
}

int QuectelDriver::mqttSubscribe(const char* topic, uint8_t qos) {
  if (!mqttUp_) return SPACEIOT_ERR_NOT_CONNECTED;
  if (!safeToken(topic, false) || qos > 1) return SPACEIOT_ERR_INVALID_ARG;
  int32_t result = -1;
  if (at_.start(F("AT+QMTSUB=")).addUInt(kMqtt).add(F(",")).addUInt(nextMsgId()).add(F(",")).addQuoted(topic).add(F(",")).addUInt(qos).exec(10000) != SPACEIOT_OK ||
      resultCode(F("+QMTSUB:"), 20000, 2, &result) != SPACEIOT_OK || result != 0) {
    return SPACEIOT_ERR_MQTT;
  }
  return SPACEIOT_OK;
}

int QuectelDriver::mqttDisconnect() {
  const bool was = mqttUp_;
  mqttUp_ = false;
  if (at_.start(F("AT+QMTDISC=")).addUInt(kMqtt).exec(5000) != SPACEIOT_OK) return was ? SPACEIOT_ERR_MQTT : SPACEIOT_OK;
  at_.waitFor(F("+QMTDISC:"), 5000);
  return SPACEIOT_OK;
}

void QuectelDriver::setMessageHandler(SpaceIoTMessageHandler handler, void* ctx) {
  handler_ = handler;
  handlerCtx_ = ctx;
}

void QuectelDriver::loop() { at_.poll(); }

// ── URCs ──────────────────────────────────────────────────────────────────────

void QuectelDriver::onUrc(void* ctx, const char* line) { static_cast<QuectelDriver*>(ctx)->handleUrc(line); }

bool QuectelDriver::parseRecv(char* line, const char** topic, const char** payload, size_t* len) {
  // +QMTRECV: <idx>,<msgid>,"<topic>",<len>,"<payload>"      (recv/mode 0,1)
  // +QMTRECV: <idx>,<msgid>,"<topic>","<payload>"            (modules without the length field)
  char* t = strchr(line, '"');
  if (!t) return false;
  char* tEnd = strchr(t + 1, '"');
  if (!tEnd || tEnd[1] != ',') return false;
  *tEnd = 0;
  char* p = tEnd + 2;
  size_t declared = 0;
  bool hasLen = false;
  if (*p >= '0' && *p <= '9') {
    while (*p >= '0' && *p <= '9') { declared = declared * 10 + (size_t)(*p - '0'); ++p; }
    if (*p != ',') return false;
    ++p;
    hasLen = true;
  }
  if (*p != '"') return false;
  ++p;
  size_t avail = strlen(p);
  if (avail == 0 || p[avail - 1] != '"') return false;  // the line was cut: drop it
  size_t n = avail - 1;
  if (hasLen && declared != n) return false;            // a payload containing CR/LF arrives split: drop it
  p[n] = 0;
  *topic = t + 1;
  *payload = p;
  *len = n;
  return true;
}

void QuectelDriver::handleUrc(const char* line) {
  if (strncmp_P(line, PSTR("+QMTSTAT:"), 9) == 0) {  // the broker or the network closed the session
    mqttUp_ = false;
    return;
  }
  if (strncmp_P(line, PSTR("+QMTRECV:"), 9) == 0 && handler_) {
    // Parsed in place: the transport's line buffer is consumed after this call returns.
    const char* topic = nullptr;
    const char* payload = nullptr;
    size_t len = 0;
    if (parseRecv(const_cast<char*>(line), &topic, &payload, &len)) handler_(handlerCtx_, topic, payload, len);
  }
}

#define SPACEIOT_LIBRARY_SOURCE 1
#include "NeowayDriver.h"

using namespace spaceiot_modem;

namespace {
const uint8_t kSslMax = 5;  // AT+TLSCFG contexts 0–5

// Raw HTTP/1.1 response parser fed one byte at a time: status line, headers (only
// Content-Length is kept), then the body into the caller's buffer. Headers never occupy the
// buffer, so a short body is read whole however many headers the server sends.
struct HttpStream {
  enum Phase : uint8_t { STATUS, HEADERS, BODY };
  uint8_t phase;
  char line[24];  // the start of the current line, lower case
  uint8_t len;
  int status;
  bool haveLen;
  uint32_t contentLen;
  uint32_t seen;
  char* out;
  size_t cap;
  size_t n;
  bool cut;

  HttpStream(char* o, size_t c) : phase(STATUS), len(0), status(0), haveLen(false), contentLen(0), seen(0), out(o), cap(c), n(0), cut(false) {
    line[0] = 0;
    out[0] = 0;
  }
  bool done() const { return phase == BODY && haveLen && seen >= contentLen; }

  void feed(char c) {
    if (phase == BODY) {
      ++seen;
      if (n + 1 < cap) { out[n++] = c; out[n] = 0; }
      else cut = true;
      return;
    }
    if (c == '\r') return;
    if (c != '\n') {
      if ((size_t)len + 1 < sizeof(line)) line[len++] = (c >= 'A' && c <= 'Z') ? (char)(c + 32) : c;
      return;
    }
    line[len] = 0;
    if (phase == STATUS) {
      if (len) {
        // "http/1.1 200 ok"
        const char* p = strncmp_P(line, PSTR("http/"), 5) == 0 ? strchr(line, ' ') : nullptr;
        if (p && p[1] >= '1' && p[1] <= '9' && p[2] >= '0' && p[2] <= '9' && p[3] >= '0' && p[3] <= '9') {
          status = (p[1] - '0') * 100 + (p[2] - '0') * 10 + (p[3] - '0');
        }
        phase = HEADERS;
      }
    } else if (len == 0) {
      phase = BODY;
    } else if (strncmp_P(line, PSTR("content-length:"), 15) == 0) {
      const char* p = line + 15;
      while (*p == ' ') ++p;
      uint32_t v = 0;
      bool any = false;
      while (*p >= '0' && *p <= '9') { v = v * 10 + (uint32_t)(*p - '0'); ++p; any = true; }
      haveLen = any;
      contentLen = v;
    }
    len = 0;
  }
};

void writeNumber(AtTransport& at, uint32_t v) {
  char d[11];
  uint8_t i = sizeof(d);
  do { d[--i] = (char)('0' + v % 10); v /= 10; } while (v && i);
  at.writeRaw(d + i, sizeof(d) - i);
}
}  // namespace

NeowayDriver::NeowayDriver(AtTransport& at)
    : at_(at), mqttUp_(false), verified_(false), httpClosed_(false), subscribing_(false), connRc_(-1), handler_(nullptr), handlerCtx_(nullptr) {
  at_.setUrcHandler(&NeowayDriver::onUrc, this);
  at_.setUrcPrefixes(F("+MQTTSUB:|+MQTTDISCONN|+MQTTCONN:|+HTTPCLOSED|+TCPCLOSE|+PPPSTATUS:CLOSED"));
}

// ── Modem ─────────────────────────────────────────────────────────────────────

int NeowayDriver::begin() {
  int r = probe(at_);
  if (r != SPACEIOT_OK) return r;
  verified_ = at_.start(F("AT+CGMM")).exec(2000) == SPACEIOT_OK && strstr(at_.response(), "NL668") != nullptr;
  return SPACEIOT_OK;
}

// PWRKEY ≥ 500 ms starts the NL668.
int NeowayDriver::powerOn(int pwrKeyPin, int statusPin) { return spaceiot_modem::powerOn(*this, pwrKeyPin, statusPin, 800, 20000); }

bool NeowayDriver::ipUp() {
  // "+XIIC:    1, 10.12.0.7" (1 = data call up).
  int32_t state = 0;
  return at_.start(F("AT+XIIC?")).exec(5000, F("+XIIC:")) == SPACEIOT_OK && AtTransport::field(at_.response(), 0, &state) && state == 1 &&
         hasIpv4(at_.response());
}

int NeowayDriver::waitForNetwork(const char* apn, const char* user, const char* pass, uint32_t timeoutMs) {
  if (!apn || !safeToken(apn, false) || !safeOptional(user) || !safeOptional(pass)) return SPACEIOT_ERR_INVALID_ARG;
  const uint32_t start = spaceiot::nowMs();
  if (!waitSim(at_, start, timeoutMs)) return SPACEIOT_ERR_NO_SIM;
  bool reg = false;
  while (!reg && (uint32_t)(spaceiot::nowMs() - start) < timeoutMs) {
    reg = registered(at_, F("AT+CEREG?"), F("+CEREG:")) || registered(at_, F("AT+CREG?"), F("+CREG:"));
    if (!reg) spaceiot::sleepMs(1000);
  }
  if (!reg) return SPACEIOT_ERR_NO_NETWORK;
  operatorSelected(at_);  // diagnostic only
  if (ipUp()) return SPACEIOT_OK;
  int r = at_.start(F("AT+CGDCONT=1,\"IP\",")).addQuoted(apn).exec(10000);
  if (r != SPACEIOT_OK) return r == SPACEIOT_ERR_INVALID_ARG ? r : SPACEIOT_ERR_NO_NETWORK;
  if (user && *user) {
    // Neoway: <cid>,<auth_type>,<user>,<password>; 1 = PAP.
    if (at_.start(F("AT+XGAUTH=1,1,")).addQuoted(user).add(F(",")).addQuoted(pass ? pass : "").exec(10000) != SPACEIOT_OK) return SPACEIOT_ERR_NO_NETWORK;
  }
  if (at_.start(F("AT+XIIC=1")).exec(10000) != SPACEIOT_OK) return SPACEIOT_ERR_NO_NETWORK;
  const uint32_t dial = spaceiot::nowMs();
  while ((uint32_t)(spaceiot::nowMs() - dial) < 30000) {
    if (ipUp()) return SPACEIOT_OK;
    spaceiot::sleepMs(1000);
  }
  return SPACEIOT_ERR_NO_NETWORK;
}

int NeowayDriver::getImei(char* out, size_t cap) { return readImei(at_, F("AT+CGSN"), out, cap); }
int NeowayDriver::getIccid(char* out, size_t cap) { return readIccid(at_, F("AT+CCID"), F("+CCID:"), out, cap); }
int NeowayDriver::getSignalDbm(int16_t* dbm) { return signalDbm(at_, dbm); }

int NeowayDriver::configureTls(uint8_t ctx, const char* caFile) {
  if (!caFile || !safeToken(caFile, false) || ctx > kSslMax) return SPACEIOT_ERR_INVALID_ARG;
  if (at_.start(F("AT+TLSCFG=")).addUInt(ctx).add(F(",\"sslversion\",3")).exec(5000) != SPACEIOT_OK ||  // TLS 1.2
      at_.start(F("AT+TLSCFG=")).addUInt(ctx).add(F(",\"authmode\",1")).exec(5000) != SPACEIOT_OK ||    // verify the server
      at_.start(F("AT+TLSCFG=")).addUInt(ctx).add(F(",\"cacert\",")).addQuoted(caFile).exec(5000) != SPACEIOT_OK) {
    return SPACEIOT_ERR_TLS;
  }
  return SPACEIOT_OK;
}

int NeowayDriver::installCaCert(const char* name, SPACEIOT_FLASH_STR pem) {
  if (!safeToken(name, false) || !pem) return SPACEIOT_ERR_INVALID_ARG;
  const size_t len = strlen_P(reinterpret_cast<const char*>(pem));
  if (!len) return SPACEIOT_ERR_INVALID_ARG;
  if (at_.start(F("AT+TLSCERT=")).addQuoted(name).add(F(",")).addUInt(len).execPrompt(5000) != SPACEIOT_OK) return SPACEIOT_ERR_TLS;
  at_.writeRawP(pem);
  return at_.waitOk(20000) == SPACEIOT_OK ? SPACEIOT_OK : SPACEIOT_ERR_TLS;
}

// ── HTTPS (zero-touch bootstrap) ──────────────────────────────────────────────

int NeowayDriver::httpPostJson(const char* host, uint16_t port, const char* path, uint8_t ctx,
                               const char* headerName, const char* headerValue, const char* body,
                               char* response, size_t responseCap, SpaceIoTHttpResult* res) {
  if (res) { res->status = 0; res->bodyLen = 0; res->truncated = false; }
  if (!safeToken(host, false) || !safeToken(path, false) || path[0] != '/' || !body || !response || responseCap < 2 || ctx > kSslMax || port == 0) return SPACEIOT_ERR_INVALID_ARG;
  if (headerName && (!safeToken(headerName, false) || !safeToken(headerValue, true))) return SPACEIOT_ERR_INVALID_ARG;
  at_.start(F("AT+HTTPCLOSE")).exec(3000);  // a session left over from before a reset
  if (at_.start(F("AT+HTTPPARA=url,\"")).add(host).add(path).add(F("\"")).exec(5000) != SPACEIOT_OK ||
      at_.start(F("AT+HTTPPARA=port,")).addUInt(port).exec(5000) != SPACEIOT_OK) {
    return SPACEIOT_ERR_HTTP;
  }
  if (at_.start(F("AT+HTTPPARA=tls,")).addUInt(ctx).exec(5000) != SPACEIOT_OK) return SPACEIOT_ERR_TLS;  // never unverified
  httpClosed_ = false;
  if (at_.start(F("AT+HTTPSETUP")).exec(60000) != SPACEIOT_OK) return SPACEIOT_ERR_HTTP;  // TCP + TLS handshake
  const int r = exchange(host, port, path, headerName, headerValue, body, response, responseCap, res);
  at_.start(F("AT+HTTPCLOSE")).exec(5000);
  return r;
}

int NeowayDriver::exchange(const char* host, uint16_t port, const char* path, const char* headerName, const char* headerValue,
                           const char* body, char* response, size_t responseCap, SpaceIoTHttpResult* res) {
  const size_t bodyLen = strlen(body);
  // POST <path> HTTP/1.1 ⏎ Host ⏎ Content-Type ⏎ Content-Length ⏎ [header ⏎] Connection: close ⏎⏎ body
  size_t total = 5 + strlen(path) + 17 + strlen(host) + (port != 443 ? 1 + decimalLen(port) : 0) + 2 + 32 + 16 + decimalLen(bodyLen) + 2 + 21 + bodyLen;
  if (headerName) total += strlen(headerName) + 2 + strlen(headerValue) + 2;
  if (at_.start(F("AT+HTTPACTION=99,")).addUInt(total).execPrompt(10000) != SPACEIOT_OK) return SPACEIOT_ERR_HTTP;
  at_.writeRawP(F("POST "));
  at_.writeRaw(path, strlen(path));
  at_.writeRawP(F(" HTTP/1.1\r\nHost: "));
  at_.writeRaw(host, strlen(host));
  if (port != 443) { at_.writeRawP(F(":")); writeNumber(at_, port); }
  at_.writeRawP(F("\r\n"));
  at_.writeRawP(F("Content-Type: application/json\r\n"));
  at_.writeRawP(F("Content-Length: "));
  writeNumber(at_, bodyLen);
  at_.writeRawP(F("\r\n"));
  if (headerName) {
    at_.writeRaw(headerName, strlen(headerName));
    at_.writeRawP(F(": "));
    at_.writeRaw(headerValue, strlen(headerValue));
    at_.writeRawP(F("\r\n"));
  }
  at_.writeRawP(F("Connection: close\r\n\r\n"));
  at_.writeRaw(body, bodyLen);  // `response` may alias `body`: not read after this

  HttpStream s(response, responseCap);
  uint32_t wait = 60000;
  bool broken = false;
  while (!s.done() && !broken) {
    if (at_.waitFor(F("+HTTPRECV:"), wait) != SPACEIOT_OK) break;  // OK of the send comes first; skipped
    wait = 5000;
    uint32_t chunk = 0;
    if (!lastNumber(at_.response(), &chunk)) break;
    for (uint32_t i = 0; i < chunk; ++i) {
      char b[2];
      if (at_.readRawN(b, sizeof(b), 1, nullptr, nullptr, 5000) != SPACEIOT_OK) { broken = true; break; }
      s.feed(b[0]);
    }
    if (httpClosed_ && !s.done()) {  // the server closed: what arrived is the whole response
      if (!s.haveLen && s.phase == HttpStream::BODY) break;
    }
  }
  if (res) { res->status = s.status; res->bodyLen = s.n; res->truncated = s.cut; }
  if (s.status < 100 || s.phase != HttpStream::BODY) return SPACEIOT_ERR_HTTP;
  if (s.haveLen && s.seen < s.contentLen) return SPACEIOT_ERR_HTTP;  // cut off by the network
  return SPACEIOT_OK;
}

// ── MQTT ──────────────────────────────────────────────────────────────────────

int NeowayDriver::mqttConnect(const SpaceIoTMqttOptions& o) {
  if (!safeToken(o.host, false) || !safeToken(o.clientId, false) || (o.username && !safeToken(o.username, false)) ||
      (o.password && !safeToken(o.password, false)) || (o.willTopic && (!safeToken(o.willTopic, false) || !safeToken(o.willMessage, true))) ||
      o.willQos > 2 || o.port == 0 || o.sslContext > kSslMax) {
    return SPACEIOT_ERR_INVALID_ARG;
  }
  mqttUp_ = false;
  rx_.reset();
  at_.start(F("AT+MQTTDISCONN")).exec(5000);  // a session left over from before a reset
  if (o.useTls) {
    if (at_.start(F("AT+MQTTTLS=1,")).addUInt(o.sslContext).exec(5000) != SPACEIOT_OK) return SPACEIOT_ERR_TLS;
  } else {
    at_.start(F("AT+MQTTTLS=0")).exec(5000);
  }
  int r = at_.start(F("AT+MQTTCONNPARAM=")).addQuoted(o.clientId).add(F(",")).addQuoted(o.username ? o.username : "")
              .add(F(",")).addQuoted(o.password ? o.password : "").exec(5000);
  if (r == SPACEIOT_ERR_OVERFLOW || r == SPACEIOT_ERR_INVALID_ARG) return r;
  if (r != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  if (o.willTopic) {
    // Non-fatal: a module that refuses the will still connects (offline is then seen from telemetry age).
    at_.start(F("AT+MQTTWILLPARAM=1,")).addUInt(o.willQos).add(o.willRetain ? F(",1,") : F(",0,")).addQuoted(o.willTopic).add(F(","))
        .addQuoted(o.willMessage).exec(5000);
  }
  connRc_ = -1;
  r = at_.start(F("AT+MQTTCONN=\"")).add(o.host).add(F(":")).addUInt(o.port).add(F("\",1,")).addUInt(o.keepAliveS ? o.keepAliveS : 60).exec(60000);  // clean session
  if (r == SPACEIOT_ERR_OVERFLOW || r == SPACEIOT_ERR_INVALID_ARG) return r;
  // "+MQTTCONN: <rc>" carries the CONNACK code: 4 bad user name / password, 5 not authorized.
  const uint32_t start = spaceiot::nowMs();
  while (r == SPACEIOT_OK && (uint32_t)(spaceiot::nowMs() - start) < 30000) {
    if (connRc_ == 4 || connRc_ == 5) break;
    int32_t state = 0;
    if (at_.start(F("AT+MQTTSTATE?")).exec(5000, F("+MQTTSTATE:")) == SPACEIOT_OK && AtTransport::field(at_.response(), 0, &state) && state == 1) {
      mqttUp_ = true;
      return SPACEIOT_OK;
    }
    if (connRc_ > 0) break;  // refused
    spaceiot::sleepMs(1000);
  }
  if (connRc_ == 4 || connRc_ == 5) return SPACEIOT_ERR_MQTT_AUTH;
  return SPACEIOT_ERR_MQTT;
}

int NeowayDriver::mqttPublish(const char* topic, const char* payload, size_t len, uint8_t qos, bool retain) {
  if (!mqttUp_) return SPACEIOT_ERR_NOT_CONNECTED;
  if (!safeToken(topic, false) || (!payload && len) || qos > 1 || len > 1024) return SPACEIOT_ERR_INVALID_ARG;
  // Length mode: the payload (JSON with quotes) goes raw after the '>' prompt.
  if (at_.start(F("AT+MQTTPUB=")).addQuoted(topic).add(F(",")).addUInt(qos).add(retain ? F(",1,") : F(",0,")).addUInt(len).execPrompt(5000) != SPACEIOT_OK) {
    return SPACEIOT_ERR_MQTT;
  }
  at_.writeRaw(payload, len);
  return at_.waitOk(20000) == SPACEIOT_OK ? SPACEIOT_OK : SPACEIOT_ERR_MQTT;
}

int NeowayDriver::mqttSubscribe(const char* topic, uint8_t qos) {
  if (!mqttUp_) return SPACEIOT_ERR_NOT_CONNECTED;
  if (!safeToken(topic, false) || qos > 1) return SPACEIOT_ERR_INVALID_ARG;
  subscribing_ = true;  // the acknowledgement shares the +MQTTSUB: prefix of incoming messages
  const int r = at_.start(F("AT+MQTTSUB=")).addQuoted(topic).add(F(",")).addUInt(qos).exec(20000);
  subscribing_ = false;
  return r == SPACEIOT_OK ? SPACEIOT_OK : SPACEIOT_ERR_MQTT;
}

int NeowayDriver::mqttDisconnect() {
  const bool was = mqttUp_;
  mqttUp_ = false;
  rx_.reset();
  const bool clean = at_.start(F("AT+MQTTDISCONN")).exec(5000) == SPACEIOT_OK;
  return clean || !was ? SPACEIOT_OK : SPACEIOT_ERR_MQTT;
}

void NeowayDriver::setMessageHandler(SpaceIoTMessageHandler handler, void* ctx) {
  handler_ = handler;
  handlerCtx_ = ctx;
}

void NeowayDriver::loop() { at_.poll(); }

// ── URCs ──────────────────────────────────────────────────────────────────────

void NeowayDriver::onUrc(void* ctx, const char* line) { static_cast<NeowayDriver*>(ctx)->handleUrc(line); }

void NeowayDriver::handleUrc(const char* line) {
  if (rx_.data(line, handler_, handlerCtx_)) return;  // the payload line of a +MQTTSUB message
  if (strncmp_P(line, PSTR("+MQTTSUB:"), 9) == 0) {
    if (!subscribing_) rx_.header(at_, line, handler_, handlerCtx_);
  } else if (strncmp_P(line, PSTR("+MQTTCONN:"), 10) == 0) {
    uint32_t rc = 0;
    if (lastNumber(line, &rc) && rc < 256) connRc_ = (int16_t)rc;
  } else if (strncmp_P(line, PSTR("+MQTTDISCONN"), 12) == 0 || strncmp_P(line, PSTR("+PPPSTATUS:CLOSED"), 17) == 0) {
    mqttUp_ = false;  // the broker or the data call dropped the session
  } else if (strncmp_P(line, PSTR("+HTTPCLOSED"), 11) == 0 || strncmp_P(line, PSTR("+TCPCLOSE"), 9) == 0) {
    httpClosed_ = true;
  }
}

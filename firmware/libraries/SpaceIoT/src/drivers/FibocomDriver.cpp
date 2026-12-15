#define SPACEIOT_LIBRARY_SOURCE 1
#include "FibocomDriver.h"

using namespace spaceiot_modem;

namespace {
const uint8_t kSslMax = 9;  // the L610 has one TLS profile; the context number is only checked
}

FibocomDriver::FibocomDriver(AtTransport& at)
    : at_(at), mqttUp_(false), verified_(false), handler_(nullptr), handlerCtx_(nullptr) {
  at_.setUrcHandler(&FibocomDriver::onUrc, this);
  at_.setUrcPrefixes(F("+MQTTRECV:|+MQTTDISCONNECTED|+MQTTPUB:|+MQTTSUB:|+MIPCALL: 0|+HTTPRES:"));
}

// ── Modem ─────────────────────────────────────────────────────────────────────

int FibocomDriver::begin() {
  int r = probe(at_);
  if (r != SPACEIOT_OK) return r;
  verified_ = at_.start(F("AT+CGMM")).exec(2000) == SPACEIOT_OK && strstr(at_.response(), "L610") != nullptr;
  return SPACEIOT_OK;
}

// PWRKEY ≥ 1 s starts the L610.
int FibocomDriver::powerOn(int pwrKeyPin, int statusPin) { return spaceiot_modem::powerOn(*this, pwrKeyPin, statusPin, 1200, 20000); }

int FibocomDriver::openNetwork() {
  // "+MIPCALL: 1,<ip>" when the data call is already up.
  if (at_.start(F("AT+MIPCALL?")).exec(5000, F("+MIPCALL:")) == SPACEIOT_OK && hasIpv4(at_.response())) return SPACEIOT_OK;
  if (at_.start(F("AT+MIPCALL=1")).exec(10000, F("+MIPCALL:")) != SPACEIOT_OK) return SPACEIOT_ERR_NO_NETWORK;
  // The address comes with OK or as "+MIPCALL: <ip>" afterwards.
  if (!hasIpv4(at_.response()) && (at_.waitFor(F("+MIPCALL:"), 60000) != SPACEIOT_OK || !hasIpv4(at_.response()))) return SPACEIOT_ERR_NO_NETWORK;
  return SPACEIOT_OK;
}

int FibocomDriver::waitForNetwork(const char* apn, const char* user, const char* pass, uint32_t timeoutMs) {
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
  int r = at_.start(F("AT+CGDCONT=1,\"IP\",")).addQuoted(apn).exec(10000);
  if (r != SPACEIOT_OK) return r == SPACEIOT_ERR_INVALID_ARG ? r : SPACEIOT_ERR_NO_NETWORK;
  if (user && *user) {
    // 3GPP order: <cid>,<auth_prot>,<userid>,<password>; 1 = PAP.
    if (at_.start(F("AT+CGAUTH=1,1,")).addQuoted(user).add(F(",")).addQuoted(pass ? pass : "").exec(10000) != SPACEIOT_OK) return SPACEIOT_ERR_NO_NETWORK;
  }
  return openNetwork();
}

int FibocomDriver::getImei(char* out, size_t cap) { return readImei(at_, F("AT+CGSN"), out, cap); }
int FibocomDriver::getIccid(char* out, size_t cap) { return readIccid(at_, F("AT+CCID"), F("+CCID:"), out, cap); }
int FibocomDriver::getSignalDbm(int16_t* dbm) { return signalDbm(at_, dbm); }

int FibocomDriver::configureTls(uint8_t ctx, const char* caFile) {
  // One trust store (AT+GTSSLFILE="TRUSTFILE"): caFile names what installCaCert() stored.
  if (!caFile || !safeToken(caFile, false) || ctx > kSslMax) return SPACEIOT_ERR_INVALID_ARG;
  if (at_.start(F("AT+GTSSLVER=3")).exec(5000) != SPACEIOT_OK ||  // TLS 1.2
      at_.start(F("AT+GTSSLMODE=1")).exec(5000) != SPACEIOT_OK) {  // verify the server
    return SPACEIOT_ERR_TLS;
  }
  return SPACEIOT_OK;
}

int FibocomDriver::installCaCert(const char* name, SPACEIOT_FLASH_STR pem) {
  if (!safeToken(name, false) || !pem) return SPACEIOT_ERR_INVALID_ARG;
  const size_t len = strlen_P(reinterpret_cast<const char*>(pem));
  if (!len) return SPACEIOT_ERR_INVALID_ARG;
  if (at_.start(F("AT+GTSSLFILE=\"TRUSTFILE\",")).addUInt(len).execPrompt(5000) != SPACEIOT_OK) return SPACEIOT_ERR_TLS;
  at_.writeRawP(pem);
  return at_.waitOk(20000) == SPACEIOT_OK ? SPACEIOT_OK : SPACEIOT_ERR_TLS;
}

// ── HTTPS (zero-touch bootstrap) ──────────────────────────────────────────────

int FibocomDriver::httpPostJson(const char* host, uint16_t port, const char* path, uint8_t ctx,
                                const char* headerName, const char* headerValue, const char* body,
                                char* response, size_t responseCap, SpaceIoTHttpResult* res) {
  if (res) { res->status = 0; res->bodyLen = 0; res->truncated = false; }
  if (!safeToken(host, false) || !safeToken(path, false) || path[0] != '/' || !body || !response || responseCap < 2 || ctx > kSslMax) return SPACEIOT_ERR_INVALID_ARG;
  if (headerName && (!safeToken(headerName, false) || !safeToken(headerValue, true))) return SPACEIOT_ERR_INVALID_ARG;
  if (at_.start(F("AT+HTTPSET=\"URL\",\"https://")).add(host).add(F(":")).addUInt(port).add(path).add(F("\"")).exec(5000) != SPACEIOT_OK ||
      at_.start(F("AT+HTTPSET=\"CONTYPE\",\"application/json\"")).exec(5000) != SPACEIOT_OK) {
    return SPACEIOT_ERR_HTTP;
  }
  if (headerName && at_.start(F("AT+HTTPSET=\"UHEADER\",\"")).add(headerName).add(F(": ")).add(headerValue).add(F("\"")).exec(5000) != SPACEIOT_OK) return SPACEIOT_ERR_HTTP;
  const size_t bodyLen = strlen(body);
  if (at_.start(F("AT+HTTPDATA=")).addUInt(bodyLen).execPrompt(10000) != SPACEIOT_OK) return SPACEIOT_ERR_HTTP;
  at_.writeRaw(body, bodyLen);  // `response` may alias `body`: not read after this
  if (at_.waitOk(10000) != SPACEIOT_OK) return SPACEIOT_ERR_HTTP;
  if (at_.start(F("AT+HTTPACT=1")).exec(10000) != SPACEIOT_OK || at_.waitFor(F("+HTTPRES:"), 120000) != SPACEIOT_OK) return SPACEIOT_ERR_HTTP;
  // +HTTPRES: <err>,<status>,<len>; err != 0 is a module error (DNS, TLS handshake, timeout).
  int32_t err = -1, status = 0, len = 0;
  if (!AtTransport::field(at_.response(), 0, &err) || !AtTransport::field(at_.response(), 1, &status)) return SPACEIOT_ERR_HTTP;
  AtTransport::field(at_.response(), 2, &len);
  if (res) res->status = (int)status;
  if (err != 0) return SPACEIOT_ERR_HTTP;
  if (status < 100 || status >= 600) return SPACEIOT_ERR_HTTP;
  response[0] = 0;
  if (len > 0) {
    if (at_.start(F("AT+HTTPREAD=0,")).addUInt((uint32_t)len).execUntil(10000, F("+HTTPREAD:")) != SPACEIOT_OK) return SPACEIOT_ERR_HTTP;
    uint32_t chunk = 0;
    if (!lastNumber(at_.response(), &chunk)) return SPACEIOT_ERR_HTTP;
    size_t n = 0;
    bool cut = false;
    const int rr = at_.readRawN(response, responseCap, chunk, &n, &cut, 30000);
    at_.waitOk(3000);
    if (rr != SPACEIOT_OK && rr != SPACEIOT_ERR_OVERFLOW) return SPACEIOT_ERR_HTTP;
    if (res) { res->bodyLen = n; res->truncated = cut; }
  }
  return SPACEIOT_OK;
}

// ── MQTT ──────────────────────────────────────────────────────────────────────

int FibocomDriver::mqttConnect(const SpaceIoTMqttOptions& o) {
  if (!safeToken(o.host, false) || !safeToken(o.clientId, false) || (o.username && !safeToken(o.username, false)) ||
      (o.password && !safeToken(o.password, false)) || (o.willTopic && (!safeToken(o.willTopic, false) || !safeToken(o.willMessage, true))) ||
      o.willQos > 2 || o.port == 0 || o.sslContext > kSslMax) {
    return SPACEIOT_ERR_INVALID_ARG;
  }
  mqttUp_ = false;
  rx_.reset();
  at_.start(F("AT+MQTTDISC=1")).exec(5000);  // a session left over from before a reset
  int r = at_.start(F("AT+MQTTCFG=1,")).addQuoted(o.host).add(F(",")).addUInt(o.port).add(F(",")).addQuoted(o.clientId).add(F(","))
              .addUInt(o.keepAliveS ? o.keepAliveS : 60).add(F(",1")).add(o.useTls ? F(",1") : F(",0")).exec(5000);  // clean session
  if (r == SPACEIOT_ERR_OVERFLOW || r == SPACEIOT_ERR_INVALID_ARG) return r;
  if (r != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  if (o.username && at_.start(F("AT+MQTTUSER=1,")).addQuoted(o.username).add(F(",")).addQuoted(o.password ? o.password : "").exec(5000) != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  if (o.willTopic) {
    // Non-fatal: a module that refuses the will still connects (offline is then seen from telemetry age).
    at_.start(F("AT+MQTTWILL=1,")).addUInt(o.willQos).add(o.willRetain ? F(",1,") : F(",0,")).addQuoted(o.willTopic).add(F(",")).addQuoted(o.willMessage).exec(5000);
  }
  r = at_.start(F("AT+MQTTCONN=1")).exec(10000, F("+MQTTCONN:"));
  if (r != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  if (!at_.response()[0] && at_.waitFor(F("+MQTTCONN:"), 60000) != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  // +MQTTCONN: 1,<rc>: CONNACK code (0 accepted, 4 bad user name / password, 5 not authorized);
  // negative values are transport errors (TLS handshake: -2 / -3).
  int32_t rc = -1;
  if (!AtTransport::field(at_.response(), 1, &rc)) return SPACEIOT_ERR_MQTT;
  if (rc == 0) {
    mqttUp_ = true;
    return SPACEIOT_OK;
  }
  if (rc == 4 || rc == 5) return SPACEIOT_ERR_MQTT_AUTH;
  if (o.useTls && (rc == -2 || rc == -3)) return SPACEIOT_ERR_TLS;
  return SPACEIOT_ERR_MQTT;
}

int FibocomDriver::mqttPublish(const char* topic, const char* payload, size_t len, uint8_t qos, bool retain) {
  if (!mqttUp_) return SPACEIOT_ERR_NOT_CONNECTED;
  if (!safeToken(topic, false) || (!payload && len) || qos > 1 || len > 1024) return SPACEIOT_ERR_INVALID_ARG;
  // Length mode: the payload (JSON with quotes) goes raw after the '>' prompt.
  if (at_.start(F("AT+MQTTPUB=1,")).addQuoted(topic).add(F(",")).addUInt(qos).add(retain ? F(",1,") : F(",0,")).addUInt(len).execPrompt(5000) != SPACEIOT_OK) {
    return SPACEIOT_ERR_MQTT;
  }
  at_.writeRaw(payload, len);
  return at_.waitOk(20000) == SPACEIOT_OK ? SPACEIOT_OK : SPACEIOT_ERR_MQTT;
}

int FibocomDriver::mqttSubscribe(const char* topic, uint8_t qos) {
  if (!mqttUp_) return SPACEIOT_ERR_NOT_CONNECTED;
  if (!safeToken(topic, false) || qos > 1) return SPACEIOT_ERR_INVALID_ARG;
  return at_.start(F("AT+MQTTSUB=1,")).addQuoted(topic).add(F(",")).addUInt(qos).exec(20000) == SPACEIOT_OK ? SPACEIOT_OK : SPACEIOT_ERR_MQTT;
}

int FibocomDriver::mqttDisconnect() {
  const bool was = mqttUp_;
  mqttUp_ = false;
  rx_.reset();
  const bool clean = at_.start(F("AT+MQTTDISC=1")).exec(5000) == SPACEIOT_OK;
  return clean || !was ? SPACEIOT_OK : SPACEIOT_ERR_MQTT;
}

void FibocomDriver::setMessageHandler(SpaceIoTMessageHandler handler, void* ctx) {
  handler_ = handler;
  handlerCtx_ = ctx;
}

void FibocomDriver::loop() { at_.poll(); }

// ── URCs ──────────────────────────────────────────────────────────────────────

void FibocomDriver::onUrc(void* ctx, const char* line) { static_cast<FibocomDriver*>(ctx)->handleUrc(line); }

void FibocomDriver::handleUrc(const char* line) {
  if (rx_.data(line, handler_, handlerCtx_)) return;  // the payload line of a +MQTTRECV
  if (strncmp_P(line, PSTR("+MQTTRECV:"), 10) == 0) {
    rx_.header(at_, line, handler_, handlerCtx_);
  } else if (strncmp_P(line, PSTR("+MQTTDISCONNECTED"), 17) == 0 || strncmp_P(line, PSTR("+MIPCALL: 0"), 11) == 0) {
    mqttUp_ = false;  // the broker or the data call dropped the session
  }
}

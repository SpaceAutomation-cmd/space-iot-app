#define SPACEIOT_LIBRARY_SOURCE 1
#include "SimComDriver.h"

#include "ModemCommon.h"

using namespace spaceiot_modem;

namespace {
const uint8_t kSslMax = 9;  // AT+CSSLCFG contexts 0–9
}

SimComDriver::SimComDriver(AtTransport& at, SimComModel model)
    : at_(at), model_(model), mqttUp_(false), verified_(false), rx_(RX_IDLE), rxTopicOk_(false), rxTopicTotal_(0),
      rxPayloadTotal_(0), rxExpect_(0), handler_(nullptr), handlerCtx_(nullptr) {
  topic_[0] = 0;
  at_.setUrcHandler(&SimComDriver::onUrc, this);
  at_.setUrcPrefixes(F("+CMQTTRXSTART:|+CMQTTRXTOPIC:|+CMQTTRXPAYLOAD:|+CMQTTRXEND:|+CMQTTCONNLOST:|+CMQTTNONET|+CMQTTPING:|"
                       "+HTTP_PEER_CLOSED|+HTTP_NONET_EVENT|+CGEV:"));
}

// ── Modem ─────────────────────────────────────────────────────────────────────

int SimComDriver::begin() {
  int r = probe(at_);
  if (r != SPACEIOT_OK) return r;
  verified_ = false;
  if (at_.start(F("AT+CGMM")).exec(2000) == SPACEIOT_OK) {
    const char* m = at_.response();
    switch (model_) {
      case SIMCOM_SIM7600G_H: verified_ = strstr(m, "SIM7600G") != nullptr; break;
      case SIMCOM_SIM7600E_H: verified_ = strstr(m, "SIM7600E") != nullptr; break;
      case SIMCOM_A7670E: verified_ = strstr(m, "A7670E") != nullptr; break;
      case SIMCOM_A7672S: verified_ = strstr(m, "A7672S") != nullptr; break;
    }
  }
  return SPACEIOT_OK;
}

// PWRKEY ≥ 500 ms starts the SIM7600; the A76xx needs ≥ 50 ms (and ≥ 2.5 s would switch it off).
int SimComDriver::powerOn(int pwrKeyPin, int statusPin) { return spaceiot_modem::powerOn(*this, pwrKeyPin, statusPin, 600, 30000); }

bool SimComDriver::netOpen() {
  int32_t state = 0;
  return at_.start(F("AT+NETOPEN?")).exec(5000, F("+NETOPEN:")) == SPACEIOT_OK && AtTransport::field(at_.response(), 0, &state) && state == 1;
}

int SimComDriver::result(SPACEIOT_FLASH_STR prefix, uint32_t timeoutMs, int32_t* code) {
  // "+CMQTTCONNECT: <client>,<err>" carries the client index first; "+NETOPEN: <err>" does not.
  int r = at_.waitFor(prefix, timeoutMs);
  if (r != SPACEIOT_OK) return r;
  const char* line = at_.response();
  return (AtTransport::field(line, 1, code) || AtTransport::field(line, 0, code)) ? SPACEIOT_OK : SPACEIOT_ERR_AT;
}

int SimComDriver::openNetwork() {
  bool up = false;
  // A76xx: activate the context directly; AT+NETOPEN is the fallback for older A76xx firmware.
  if (isA76xx()) up = at_.start(F("AT+CGACT=1,1")).exec(150000) == SPACEIOT_OK;
  if (!up) {
    if (netOpen()) {
      up = true;
    } else if (at_.start(F("AT+NETOPEN")).exec(10000) == SPACEIOT_OK) {
      int32_t err = -1;
      up = at_.waitFor(F("+NETOPEN:"), 120000) == SPACEIOT_OK && AtTransport::field(at_.response(), 0, &err) && err == 0;
    } else {
      up = netOpen();  // "+IP ERROR: Network is already opened" ends in ERROR
    }
  }
  if (!up) return SPACEIOT_ERR_NO_NETWORK;
  if (at_.start(F("AT+CGPADDR=1")).exec(5000, F("+CGPADDR:")) != SPACEIOT_OK || !hasIpv4(at_.response())) return SPACEIOT_ERR_NO_NETWORK;
  return SPACEIOT_OK;
}

int SimComDriver::waitForNetwork(const char* apn, const char* user, const char* pass, uint32_t timeoutMs) {
  if (!apn || !safeToken(apn, false) || !safeOptional(user) || !safeOptional(pass)) return SPACEIOT_ERR_INVALID_ARG;
  const uint32_t start = spaceiot::nowMs();
  if (!waitSim(at_, start, timeoutMs)) return SPACEIOT_ERR_NO_SIM;
  bool reg = false;
  while (!reg && (uint32_t)(spaceiot::nowMs() - start) < timeoutMs) {
    reg = registered(at_, F("AT+CEREG?"), F("+CEREG:")) || registered(at_, F("AT+CREG?"), F("+CREG:"));
    if (!reg) spaceiot::sleepMs(1000);
  }
  if (!reg) return SPACEIOT_ERR_NO_NETWORK;
  operatorSelected(at_);  // diagnostic: the serving operator (not required)
  int r = at_.start(F("AT+CGDCONT=1,\"IP\",")).addQuoted(apn).exec(10000);
  if (r != SPACEIOT_OK) return r == SPACEIOT_ERR_INVALID_ARG ? r : SPACEIOT_ERR_NO_NETWORK;
  if (user && *user) {
    // SIMCom order: <cid>,<auth_type>,<passwd>,<user>; 3 = PAP or CHAP.
    if (at_.start(F("AT+CGAUTH=1,3,")).addQuoted(pass ? pass : "").add(F(",")).addQuoted(user).exec(10000) != SPACEIOT_OK) return SPACEIOT_ERR_NO_NETWORK;
  }
  return openNetwork();
}

int SimComDriver::getImei(char* out, size_t cap) { return readImei(at_, F("AT+CGSN"), out, cap); }
int SimComDriver::getIccid(char* out, size_t cap) { return readIccid(at_, F("AT+CICCID"), F("+ICCID:"), out, cap); }
int SimComDriver::getSignalDbm(int16_t* dbm) { return signalDbm(at_, dbm); }

int SimComDriver::configureTls(uint8_t ctx, const char* caFile) {
  if (!caFile || !safeToken(caFile, false) || ctx > kSslMax) return SPACEIOT_ERR_INVALID_ARG;
  if (at_.start(F("AT+CSSLCFG=\"sslversion\",")).addUInt(ctx).add(F(",3")).exec(5000) != SPACEIOT_OK ||  // TLS 1.2
      at_.start(F("AT+CSSLCFG=\"authmode\",")).addUInt(ctx).add(F(",1")).exec(5000) != SPACEIOT_OK ||    // verify the server
      at_.start(F("AT+CSSLCFG=\"cacert\",")).addUInt(ctx).add(F(",")).addQuoted(caFile).exec(5000) != SPACEIOT_OK) {
    return SPACEIOT_ERR_TLS;
  }
  // Optional on older firmware: ignore the module clock for validity dates; send SNI.
  at_.start(F("AT+CSSLCFG=\"ignorelocaltime\",")).addUInt(ctx).add(F(",1")).exec(5000);
  at_.start(F("AT+CSSLCFG=\"enableSNI\",")).addUInt(ctx).add(F(",1")).exec(5000);
  return SPACEIOT_OK;
}

int SimComDriver::installCaCert(const char* name, SPACEIOT_FLASH_STR pem) {
  if (!safeToken(name, false) || !pem) return SPACEIOT_ERR_INVALID_ARG;
  const size_t len = strlen_P(reinterpret_cast<const char*>(pem));
  if (!len) return SPACEIOT_ERR_INVALID_ARG;
  if (at_.start(F("AT+CCERTDOWN=")).addQuoted(name).add(F(",")).addUInt(len).execPrompt(5000) != SPACEIOT_OK) return SPACEIOT_ERR_TLS;
  at_.writeRawP(pem);
  return at_.waitOk(20000) == SPACEIOT_OK ? SPACEIOT_OK : SPACEIOT_ERR_TLS;
}

// ── HTTPS (zero-touch bootstrap) ──────────────────────────────────────────────

int SimComDriver::httpPostJson(const char* host, uint16_t port, const char* path, uint8_t ctx,
                               const char* headerName, const char* headerValue, const char* body,
                               char* response, size_t responseCap, SpaceIoTHttpResult* res) {
  if (res) { res->status = 0; res->bodyLen = 0; res->truncated = false; }
  if (!safeToken(host, false) || !safeToken(path, false) || path[0] != '/' || !body || !response || responseCap < 2 || ctx > kSslMax) return SPACEIOT_ERR_INVALID_ARG;
  if (headerName && (!safeToken(headerName, false) || !safeToken(headerValue, true))) return SPACEIOT_ERR_INVALID_ARG;  // no header injection
  at_.start(F("AT+HTTPTERM")).exec(3000);  // a session left over from before a reset
  if (at_.start(F("AT+HTTPINIT")).exec(10000) != SPACEIOT_OK) return SPACEIOT_ERR_HTTP;
  int r = SPACEIOT_ERR_HTTP;
  do {
    if (at_.start(F("AT+HTTPPARA=\"URL\",\"https://")).add(host).add(F(":")).addUInt(port).add(path).add(F("\"")).exec(5000) != SPACEIOT_OK ||
        at_.start(F("AT+HTTPPARA=\"CONTENT\",\"application/json\"")).exec(5000) != SPACEIOT_OK) {
      break;
    }
    if (headerName && at_.start(F("AT+HTTPPARA=\"USERDATA\",\"")).add(headerName).add(F(": ")).add(headerValue).add(F("\"")).exec(5000) != SPACEIOT_OK) break;
    if (at_.start(F("AT+HTTPPARA=\"SSLCFG\",")).addUInt(ctx).exec(5000) != SPACEIOT_OK) { r = SPACEIOT_ERR_TLS; break; }  // never unverified
    const size_t bodyLen = strlen(body);
    if (at_.start(F("AT+HTTPDATA=")).addUInt(bodyLen).add(F(",10")).execUntil(10000, F("DOWNLOAD")) != SPACEIOT_OK) break;
    at_.writeRaw(body, bodyLen);  // `response` may alias `body`: not read after this
    if (at_.waitOk(10000) != SPACEIOT_OK) break;
    if (at_.start(F("AT+HTTPACTION=1")).exec(10000) != SPACEIOT_OK || at_.waitFor(F("+HTTPACTION:"), 120000) != SPACEIOT_OK) break;
    // +HTTPACTION: <method>,<status>,<datalen>; 6xx / 7xx are module errors (DNS, TLS, timeout …).
    int32_t status = 0, len = 0;
    if (!AtTransport::field(at_.response(), 1, &status)) break;
    AtTransport::field(at_.response(), 2, &len);
    if (res) res->status = (int)status;
    if (status < 100 || status >= 600) break;
    response[0] = 0;
    if (len > 0) {
      if (at_.start(F("AT+HTTPREAD=0,")).addUInt((uint32_t)len).execUntil(10000, F("+HTTPREAD:")) != SPACEIOT_OK) break;
      uint32_t chunk = 0;  // "+HTTPREAD: <len>" (A76xx) or "+HTTPREAD: DATA,<len>" (SIM7600)
      if (!lastNumber(at_.response(), &chunk)) break;
      size_t n = 0;
      bool cut = false;
      const int rr = at_.readRawN(response, responseCap, chunk, &n, &cut, 30000);
      at_.waitFor(F("+HTTPREAD:"), 3000);  // "+HTTPREAD: 0" closes the body
      if (rr != SPACEIOT_OK && rr != SPACEIOT_ERR_OVERFLOW) break;
      if (res) { res->bodyLen = n; res->truncated = cut; }
    }
    r = SPACEIOT_OK;
  } while (false);
  at_.start(F("AT+HTTPTERM")).exec(5000);
  return r;
}

// ── MQTT ──────────────────────────────────────────────────────────────────────

int SimComDriver::sendPrompted(size_t len, const char* data) {
  // The command is already built: "AT+CMQTT…=0,<len>" → '>' → exactly len bytes → OK.
  int r = at_.execPrompt(5000);
  if (r != SPACEIOT_OK) return r;
  at_.writeRaw(data, len);
  return at_.waitOk(5000);
}

void SimComDriver::releaseClient() {
  if (at_.start(F("AT+CMQTTDISC=0,60")).exec(3000) == SPACEIOT_OK) at_.waitFor(F("+CMQTTDISC:"), 5000);
  at_.start(F("AT+CMQTTREL=0")).exec(3000);
}

int SimComDriver::mqttConnect(const SpaceIoTMqttOptions& o) {
  if (!safeToken(o.host, false) || !safeToken(o.clientId, false) || (o.username && !safeToken(o.username, false)) ||
      (o.password && !safeToken(o.password, false)) || (o.willTopic && (!safeToken(o.willTopic, false) || !safeToken(o.willMessage, true))) ||
      o.willQos > 2 || o.port == 0 || o.sslContext > kSslMax) {
    return SPACEIOT_ERR_INVALID_ARG;
  }
  mqttUp_ = false;
  rx_ = RX_IDLE;
  releaseClient();  // a client left over from before a reset
  // The MQTT service: "+CMQTTSTART: 0" (started) or 23 / ERROR (already running).
  int r = at_.start(F("AT+CMQTTSTART")).exec(5000, F("+CMQTTSTART:"));
  if (r == SPACEIOT_OK) {
    if (!at_.response()[0] && at_.waitFor(F("+CMQTTSTART:"), 12000) != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
    int32_t code = -1;
    AtTransport::field(at_.response(), 0, &code);
    if (code != 0 && code != 23) return SPACEIOT_ERR_MQTT;
  } else if (r != SPACEIOT_ERR_AT) {
    return SPACEIOT_ERR_MQTT;
  }
  if (at_.start(F("AT+CMQTTACCQ=0,")).addQuoted(o.clientId).add(o.useTls ? F(",1") : F(",0")).exec(5000) != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  if (o.useTls && at_.start(F("AT+CMQTTSSLCFG=0,")).addUInt(o.sslContext).exec(5000) != SPACEIOT_OK) return SPACEIOT_ERR_TLS;
  if (o.willTopic) {
    // Last will before CONNECT; a module that refuses it still connects (offline is then seen from telemetry age).
    at_.start(F("AT+CMQTTWILLTOPIC=0,")).addUInt(strlen(o.willTopic));
    if (sendPrompted(strlen(o.willTopic), o.willTopic) == SPACEIOT_OK) {
      at_.start(F("AT+CMQTTWILLMSG=0,")).addUInt(strlen(o.willMessage)).add(F(",")).addUInt(o.willQos);
      sendPrompted(strlen(o.willMessage), o.willMessage);
    }
  }
  at_.start(F("AT+CMQTTCONNECT=0,\"tcp://")).add(o.host).add(F(":")).addUInt(o.port).add(F("\",")).addUInt(o.keepAliveS ? o.keepAliveS : 60)
      .add(F(",1"));  // clean session: no command replay
  if (o.username) at_.add(F(",")).addQuoted(o.username).add(F(",")).addQuoted(o.password ? o.password : "");
  r = at_.exec(10000);
  if (r == SPACEIOT_ERR_OVERFLOW || r == SPACEIOT_ERR_INVALID_ARG) return r;
  int32_t err = -1;
  if (r != SPACEIOT_OK || result(F("+CMQTTCONNECT:"), 60000, &err) != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  if (err == 0) {
    mqttUp_ = true;
    return SPACEIOT_OK;
  }
  // 30 bad user name or password, 31 not authorized; 32 handshake, 33 no certificate, 34 TLS session.
  if (err == 30 || err == 31) return SPACEIOT_ERR_MQTT_AUTH;
  if (err >= 32 && err <= 34) return SPACEIOT_ERR_TLS;
  return SPACEIOT_ERR_MQTT;
}

int SimComDriver::mqttPublish(const char* topic, const char* payload, size_t len, uint8_t qos, bool retain) {
  if (!mqttUp_) return SPACEIOT_ERR_NOT_CONNECTED;
  if (!safeToken(topic, false) || (!payload && len) || qos > 1 || len > 1024) return SPACEIOT_ERR_INVALID_ARG;
  const size_t tlen = strlen(topic);
  at_.start(F("AT+CMQTTTOPIC=0,")).addUInt(tlen);
  if (sendPrompted(tlen, topic) != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  if (len) {
    at_.start(F("AT+CMQTTPAYLOAD=0,")).addUInt(len);
    if (sendPrompted(len, payload) != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  }
  int32_t err = -1;
  if (at_.start(F("AT+CMQTTPUB=0,")).addUInt(qos).add(F(",60")).add(retain ? F(",1") : F("")).exec(5000) != SPACEIOT_OK ||
      result(F("+CMQTTPUB:"), 20000, &err) != SPACEIOT_OK) {
    return SPACEIOT_ERR_MQTT;
  }
  return err == 0 ? SPACEIOT_OK : SPACEIOT_ERR_MQTT;
}

int SimComDriver::mqttSubscribe(const char* topic, uint8_t qos) {
  if (!mqttUp_) return SPACEIOT_ERR_NOT_CONNECTED;
  if (!safeToken(topic, false) || qos > 1) return SPACEIOT_ERR_INVALID_ARG;
  const size_t tlen = strlen(topic);
  at_.start(F("AT+CMQTTSUBTOPIC=0,")).addUInt(tlen).add(F(",")).addUInt(qos);
  if (sendPrompted(tlen, topic) != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  int32_t err = -1;
  if (at_.start(F("AT+CMQTTSUB=0")).exec(5000) != SPACEIOT_OK || result(F("+CMQTTSUB:"), 20000, &err) != SPACEIOT_OK) return SPACEIOT_ERR_MQTT;
  return err == 0 ? SPACEIOT_OK : SPACEIOT_ERR_MQTT;
}

int SimComDriver::mqttDisconnect() {
  const bool was = mqttUp_;
  mqttUp_ = false;
  rx_ = RX_IDLE;
  int32_t err = -1;
  bool clean = at_.start(F("AT+CMQTTDISC=0,60")).exec(5000) == SPACEIOT_OK && result(F("+CMQTTDISC:"), 10000, &err) == SPACEIOT_OK && err == 0;
  at_.start(F("AT+CMQTTREL=0")).exec(3000);
  return clean || !was ? SPACEIOT_OK : SPACEIOT_ERR_MQTT;
}

void SimComDriver::setMessageHandler(SpaceIoTMessageHandler handler, void* ctx) {
  handler_ = handler;
  handlerCtx_ = ctx;
}

void SimComDriver::loop() { at_.poll(); }

// ── URCs ──────────────────────────────────────────────────────────────────────
//   +CMQTTRXSTART: 0,<topic_len>,<payload_len>
//   +CMQTTRXTOPIC: 0,<len>      ⏎ <topic>
//   +CMQTTRXPAYLOAD: 0,<len>    ⏎ <payload>
//   +CMQTTRXEND: 0
// A message split into several topic / payload chunks (longer than the module's chunk size) is
// dropped; commands are far smaller. The backend times out a command that was never ACKed.

void SimComDriver::onUrc(void* ctx, const char* line) { static_cast<SimComDriver*>(ctx)->handleUrc(line); }

void SimComDriver::handleUrc(const char* line) {
  if (rx_ == RX_TOPIC) {  // the bare topic line claimed with expectUrcData()
    const size_t n = strlen(line);
    rxTopicOk_ = n && n == rxExpect_ && n == rxTopicTotal_ && n < sizeof(topic_);
    if (rxTopicOk_) memcpy(topic_, line, n + 1);
    rx_ = RX_IDLE;
    return;
  }
  if (rx_ == RX_PAYLOAD) {  // the bare payload line (still in the transport's buffer: used in place)
    const size_t n = strlen(line);
    if (rxTopicOk_ && n == rxExpect_ && n == rxPayloadTotal_ && handler_) handler_(handlerCtx_, topic_, line, n);
    rxTopicOk_ = false;
    rx_ = RX_IDLE;
    return;
  }
  int32_t v = 0;
  if (strncmp_P(line, PSTR("+CMQTTRXSTART:"), 14) == 0) {
    int32_t t = 0, p = 0;
    rxTopicOk_ = false;
    topic_[0] = 0;
    rxTopicTotal_ = AtTransport::field(line, 1, &t) && t > 0 && t < 65535 ? (uint16_t)t : 0;
    rxPayloadTotal_ = AtTransport::field(line, 2, &p) && p >= 0 && p < 65535 ? (uint16_t)p : 0;
  } else if (strncmp_P(line, PSTR("+CMQTTRXTOPIC:"), 14) == 0) {
    rxExpect_ = AtTransport::field(line, 1, &v) && v >= 0 && v < 65535 ? (uint16_t)v : 0;
    rx_ = RX_TOPIC;
    at_.expectUrcData(1);
  } else if (strncmp_P(line, PSTR("+CMQTTRXPAYLOAD:"), 16) == 0) {
    rxExpect_ = AtTransport::field(line, 1, &v) && v >= 0 && v < 65535 ? (uint16_t)v : 0;
    rx_ = RX_PAYLOAD;
    at_.expectUrcData(1);
  } else if (strncmp_P(line, PSTR("+CMQTTRXEND:"), 12) == 0) {
    rxTopicOk_ = false;
  } else if (strncmp_P(line, PSTR("+CMQTTCONNLOST:"), 15) == 0 || strncmp_P(line, PSTR("+CMQTTNONET"), 11) == 0) {
    mqttUp_ = false;  // the broker or the network closed the session
  }
}

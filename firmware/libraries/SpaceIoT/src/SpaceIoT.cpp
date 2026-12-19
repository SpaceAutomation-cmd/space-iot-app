#define SPACEIOT_LIBRARY_SOURCE 1
#include "SpaceIoT.h"

#include <stdlib.h>

namespace {
const uint8_t kHttpSsl = 1;  // SSL contexts: bootstrap and MQTT kept separate, as in the production sketch
const uint8_t kMqttSsl = 2;

/** Appends to a fixed buffer; returns false (and stops) when it does not fit. */
struct Writer {
  char* buf;
  size_t cap;
  size_t len;
  bool ok;
  Writer(char* b, size_t c) : buf(b), cap(c), len(0), ok(c > 0) { if (c) b[0] = 0; }
  Writer& s(const char* text) {
    for (; ok && text && *text; ++text) {
      if (len + 1 >= cap) { ok = false; break; }
      buf[len++] = *text;
    }
    if (cap) buf[len < cap ? len : cap - 1] = 0;
    return *this;
  }
  Writer& p(SPACEIOT_FLASH_STR text) {
    const char* t = reinterpret_cast<const char*>(text);
    for (char c; ok && (c = (char)pgm_read_byte(t)) != 0; ++t) {
      if (len + 1 >= cap) { ok = false; break; }
      buf[len++] = c;
    }
    if (cap) buf[len < cap ? len : cap - 1] = 0;
    return *this;
  }
  Writer& u(uint32_t v) {
    char d[11];
    uint8_t n = 0;
    do { d[n++] = (char)('0' + v % 10); v /= 10; } while (v);
    char t[12];
    for (uint8_t i = 0; i < n; ++i) t[i] = d[n - 1 - i];
    t[n] = 0;
    return s(t);
  }
  Writer& i(int32_t v) {
    if (v < 0) { s("-"); return u((uint32_t)(-(v + 1)) + 1); }
    return u((uint32_t)v);
  }
  Writer& f(float v, uint8_t decimals) {
    char t[20];
    SpaceIoTClient::formatFixed(t, sizeof(t), v, decimals);
    return s(t);
  }
};

/** Settings strings go into JSON / AT commands: printable ASCII without quotes or backslashes. */
bool jsonSafe(const char* s) {
  if (!s) return false;
  for (; *s; ++s) {
    unsigned char c = (unsigned char)*s;
    if (c < 0x20 || c >= 0x7f || c == '"' || c == '\\') return false;
  }
  return true;
}

void copy(char* dst, size_t cap, const char* src) {
  if (!cap) return;
  strncpy(dst, src ? src : "", cap - 1);
  dst[cap - 1] = 0;
}
}  // namespace

SpaceIoTClient::SpaceIoTClient(SpaceIoTModem& modem, StorageAdapter& storage)
    : modem_(modem), storage_(storage), settings_(nullptr), haveCreds_(false), tlsReady_(false), authFailures_(0), lastHttp_(0),
      handler_(nullptr), handlerCtx_(nullptr), ackCount_(0), recentNext_(0), rssiDbm_(0) {
  memset(&creds_, 0, sizeof(creds_));
  serverCode_[0] = 0;
  memset(recent_, 0, sizeof(recent_));
}

int SpaceIoTClient::begin(const SpaceIoTSettings& settings) {
  settings_ = &settings;
  haveCreds_ = false;
  memset(&creds_, 0, sizeof(creds_));
  if (settings.ctrlId && settings.mqttPassword) {  // manual mode
    if (!validCtrlId(settings.ctrlId) || strlen(settings.mqttPassword) < 16 || strlen(settings.mqttPassword) > 64) return SPACEIOT_ERR_INVALID_ARG;
    copy(creds_.ctrlId, sizeof(creds_.ctrlId), settings.ctrlId);
    copy(creds_.mqttPassword, sizeof(creds_.mqttPassword), settings.mqttPassword);
    haveCreds_ = true;
  } else if (!settings.provisioningToken) {
    return SPACEIOT_ERR_INVALID_ARG;  // neither manual credentials nor a batch token
  } else if (storage_.load(creds_) && validCtrlId(creds_.ctrlId)) {
    haveCreds_ = true;
  } else {
    memset(&creds_, 0, sizeof(creds_));
  }
  modem_.setMessageHandler(&SpaceIoTClient::onMessage, this);
  return SPACEIOT_OK;
}

void SpaceIoTClient::setCommandHandler(SpaceIoTCommandHandler handler, void* ctx) {
  handler_ = handler;
  handlerCtx_ = ctx;
}

SpaceIoTState SpaceIoTClient::state() const {
  if (!settings_) return SPACEIOT_STATE_IDLE;
  if (!haveCreds_) return SPACEIOT_STATE_NEEDS_BOOTSTRAP;
  return modem_.mqttConnected() ? SPACEIOT_STATE_CONNECTED : SPACEIOT_STATE_PROVISIONED;
}

void SpaceIoTClient::forgetCredentials() {
  storage_.clear();
  if (settings_ && settings_->provisioningToken) {
    memset(&creds_, 0, sizeof(creds_));
    haveCreds_ = false;
  }
}

void SpaceIoTClient::topic(char* out, size_t cap, const char* kind) const {
  Writer(out, cap).p(F("controllers/")).s(creds_.ctrlId).s("/").s(kind);
}

// ── Bootstrap ────────────────────────────────────────────────────────────────

int SpaceIoTClient::bootstrap() {
  const SpaceIoTSettings& s = *settings_;
  if (!jsonSafe(s.boardProfileCode) || !jsonSafe(s.hardwareRevision) || !jsonSafe(s.pinoutHash) || !jsonSafe(s.firmwareVersion) ||
      !jsonSafe(s.provisioningToken) || !s.bootstrapHost || !s.bootstrapPath || !s.bootstrapCaFile || (s.macAddress && !jsonSafe(s.macAddress))) {
    return SPACEIOT_ERR_INVALID_ARG;
  }
  char imei[16];
  char iccid[23];
  int r = modem_.getImei(imei, sizeof(imei));
  if (r != SPACEIOT_OK) return r;
  const bool haveIccid = modem_.getIccid(iccid, sizeof(iccid)) == SPACEIOT_OK;
  // Without a MAC the server identifies the board by IMEI + ICCID, so the ICCID is mandatory.
  if (!s.macAddress && !haveIccid) return SPACEIOT_ERR_NO_SIM;
  if (!tlsReady_) {
    if ((r = modem_.configureTls(kHttpSsl, s.bootstrapCaFile)) != SPACEIOT_OK) return r;
    tlsReady_ = true;
  }

  char buf[SPACEIOT_HTTP_BUF];  // the request body, then (reused) the response body
  Writer w(buf, sizeof(buf));
  w.p(F("{\"imei\":\"")).s(imei).p(F("\""));
  if (s.macAddress) w.p(F(",\"macAddress\":\"")).s(s.macAddress).p(F("\""));
  if (haveIccid) w.p(F(",\"iccid\":\"")).s(iccid).p(F("\""));
  w.p(F(",\"boardProfileCode\":\"")).s(s.boardProfileCode).p(F("\",\"hardwareRevision\":\"")).s(s.hardwareRevision)
      .p(F("\",\"pinoutHash\":\"")).s(s.pinoutHash).p(F("\",\"firmwareVersion\":\"")).s(s.firmwareVersion).p(F("\"}"));
  if (!w.ok) return SPACEIOT_ERR_OVERFLOW;

  SpaceIoTHttpResult res;
  r = modem_.httpPostJson(s.bootstrapHost, s.bootstrapPort ? s.bootstrapPort : 443, s.bootstrapPath, kHttpSsl,
                          "X-Provisioning-Token", s.provisioningToken, buf, buf, sizeof(buf), &res);
  lastHttp_ = (int16_t)res.status;
  serverCode_[0] = 0;
  if (r != SPACEIOT_OK) return r;
  if (res.status != 200) {
    jsonString(buf, "code", serverCode_, sizeof(serverCode_));
    return SPACEIOT_ERR_HTTP;
  }
  SpaceIoTCredentials c;
  memset(&c, 0, sizeof(c));
  float port = 0;
  if (!jsonString(buf, "ctrlId", c.ctrlId, sizeof(c.ctrlId)) || !validCtrlId(c.ctrlId) ||
      !jsonString(buf, "mqttPassword", c.mqttPassword, sizeof(c.mqttPassword)) || strlen(c.mqttPassword) < 16) {
    copy(serverCode_, sizeof(serverCode_), "BOOTSTRAP_RESPONSE_INVALID");
    return SPACEIOT_ERR_HTTP;
  }
  jsonString(buf, "mqttHost", c.mqttHost, sizeof(c.mqttHost));  // optional (null → settings)
  if (jsonNumber(buf, "mqttPort", &port) && port > 0 && port < 65536) c.mqttPort = (uint16_t)port;
  memset(buf, 0, sizeof(buf));  // the password does not linger on the stack
  creds_ = c;
  haveCreds_ = true;
  authFailures_ = 0;
  storage_.save(creds_);
  memset(&c, 0, sizeof(c));
  return SPACEIOT_OK;
}

// ── Connection ───────────────────────────────────────────────────────────────

int SpaceIoTClient::connect() {
  if (!settings_) return SPACEIOT_ERR_INVALID_ARG;
  const SpaceIoTSettings& s = *settings_;
  int r = modem_.begin();
  if (r != SPACEIOT_OK) return r;
  tlsReady_ = false;
  if ((r = modem_.waitForNetwork(s.apn ? s.apn : "", s.apnUser, s.apnPass, 180000)) != SPACEIOT_OK) return r;
  int16_t dbm = 0;
  rssiDbm_ = modem_.getSignalDbm(&dbm) == SPACEIOT_OK ? dbm : 0;
  if (!haveCreds_ && (r = bootstrap()) != SPACEIOT_OK) return r;
  if (s.mqttTls && (r = modem_.configureTls(kMqttSsl, s.mqttCaFile)) != SPACEIOT_OK) return r;

  char state[48];
  topic(state, sizeof(state), "state");
  SpaceIoTMqttOptions o;
  o.host = creds_.mqttHost[0] ? creds_.mqttHost : s.mqttHost;
  o.port = creds_.mqttPort ? creds_.mqttPort : s.mqttPort;
  o.clientId = creds_.ctrlId;
  o.username = creds_.ctrlId;
  o.password = creds_.mqttPassword;
  o.keepAliveS = s.keepAliveS ? s.keepAliveS : 60;
  o.useTls = s.mqttTls;
  o.sslContext = kMqttSsl;
  o.willTopic = state;
  o.willMessage = "offline";
  o.willQos = 0;
  o.willRetain = false;
  r = modem_.mqttConnect(o);
  if (r == SPACEIOT_ERR_MQTT_AUTH && s.provisioningToken && ++authFailures_ >= 3) {
    // An operator reset the credentials: forget them so the next connect() bootstraps again.
    forgetCredentials();
    authFailures_ = 0;
  }
  if (r != SPACEIOT_OK) return r;
  authFailures_ = 0;
  char cmd[48];
  topic(cmd, sizeof(cmd), "cmd");
  return modem_.mqttSubscribe(cmd, 0);  // QoS 0 + clean session: old commands are never replayed
}

int SpaceIoTClient::publishState(const SpaceIoTIoState& io, uint32_t uptimeS) {
  if (!modem_.mqttConnected()) return SPACEIOT_ERR_NOT_CONNECTED;
#if defined(__AVR__)
  char json[224];   // 8 DI + 8 DO + 6 AI + 2 AO at most (SPACEIOT_*_MAX on AVR)
#else
  char json[384];   // 16 DI + 16 DO + 8 AI + 2 AO
#endif
  size_t n = formatState(json, sizeof(json), io, uptimeS, settings_ ? settings_->firmwareVersion : "", rssiDbm_);
  if (!n) return SPACEIOT_ERR_OVERFLOW;
  char t[48];
  topic(t, sizeof(t), "state");
  return modem_.mqttPublish(t, json, n, 0, false);
}

void SpaceIoTClient::loop() {
  modem_.loop();
  while (ackCount_ && modem_.mqttConnected()) {
    char json[96];
    Writer w(json, sizeof(json));
    w.p(F("{\"id\":\"")).s(acks_[0].id).p(acks_[0].ok ? F("\",\"st\":\"ok\"") : F("\",\"st\":\"rejected\""));
    if (acks_[0].code) w.p(F(",\"code\":\"")).s(acks_[0].code).p(F("\""));
    w.p(F("}"));
    char t[48];
    topic(t, sizeof(t), "ack");
    if (modem_.mqttPublish(t, json, w.len, 0, false) != SPACEIOT_OK) break;  // retried on the next loop
    for (uint8_t i = 1; i < ackCount_; ++i) acks_[i - 1] = acks_[i];
    --ackCount_;
  }
}

// ── Commands ─────────────────────────────────────────────────────────────────

void SpaceIoTClient::onMessage(void* ctx, const char* topicName, const char* payload, size_t len) {
  SpaceIoTClient* self = static_cast<SpaceIoTClient*>(ctx);
  char expected[48];
  self->topic(expected, sizeof(expected), "cmd");
  if (strcmp(topicName, expected) != 0) return;  // only the authorized command topic is honoured
  self->handleCommand(payload, len);
}

uint32_t SpaceIoTClient::hashId(const char* id) {
  uint32_t h = 2166136261UL;  // FNV-1a
  for (; *id; ++id) { h ^= (uint8_t)*id; h *= 16777619UL; }
  return h ? h : 1;
}

void SpaceIoTClient::queueAck(const char* id, bool ok, const char* code) {
  if (ackCount_ >= SPACEIOT_ACK_QUEUE) return;  // bounded; the backend times the command out if an ACK is lost
  Ack& a = acks_[ackCount_++];
  copy(a.id, sizeof(a.id), id);
  a.ok = ok;
  a.code = code;
}

void SpaceIoTClient::handleCommand(const char* payload, size_t len) {
  if (!payload || len > 200) return;
  char id[37];
  if (!jsonString(payload, "id", id, sizeof(id)) || !validCommandId(id)) return;  // cannot ACK without an ID
  const uint32_t h = hashId(id);
  for (uint8_t i = 0; i < SPACEIOT_RECENT_IDS; ++i) {
    if (recent_[i] == h) { queueAck(id, true, "duplicate"); return; }  // never applied twice
  }
  char ch[5];
  float v = 0;
  if (!jsonNumber(payload, "v", &v)) { queueAck(id, false, "bad_value"); return; }
  const size_t chLen = jsonString(payload, "ch", ch, sizeof(ch)) ? strlen(ch) : 0;
  // "DO1".."DO16" / "AO1".."AO2" (no leading zero); the board refuses a channel it does not have.
  uint8_t number = 0;
  if (chLen == 3 && ch[2] >= '1' && ch[2] <= '9') number = (uint8_t)(ch[2] - '0');
  else if (chLen == 4 && ch[2] >= '1' && ch[2] <= '9' && ch[3] >= '0' && ch[3] <= '9') number = (uint8_t)((ch[2] - '0') * 10 + (ch[3] - '0'));
  char kind;
  uint8_t index;
  if (ch[0] == 'D' && ch[1] == 'O' && number >= 1 && number <= SPACEIOT_DO_MAX) {
    kind = 'D';
    index = (uint8_t)(number - 1);
    if (v != 0.0f && v != 1.0f) { queueAck(id, false, "bad_value"); return; }
  } else if (ch[0] == 'A' && ch[1] == 'O' && number >= 1 && number <= SPACEIOT_AO_MAX) {
    kind = 'A';
    index = (uint8_t)(number - 1);
    const float full = settings_ && settings_->aoFullScaleV > 0 ? settings_->aoFullScaleV : 3.3f;
    if (!(v >= 0.0f && v <= full)) { queueAck(id, false, "value_out_of_range"); return; }
  } else {
    queueAck(id, false, "bad_channel");
    return;
  }
  const char* reject = "rejected_by_device";
  if (!handler_ || !handler_(handlerCtx_, kind, index, v, &reject)) { queueAck(id, false, handler_ ? reject : "no_handler"); return; }
  recent_[recentNext_] = h;
  recentNext_ = (uint8_t)((recentNext_ + 1) % SPACEIOT_RECENT_IDS);
  queueAck(id, true, nullptr);
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

bool SpaceIoTClient::validCommandId(const char* id) {
  if (!id || strlen(id) != 36) return false;
  for (uint8_t i = 0; i < 36; ++i) {
    const char c = id[i];
    const bool dash = i == 8 || i == 13 || i == 18 || i == 23;
    if (dash ? c != '-' : !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
  }
  return true;
}

bool SpaceIoTClient::validCtrlId(const char* id) {
  if (!id || strlen(id) != 20 || strncmp(id, "c4g-", 4) != 0) return false;
  for (uint8_t i = 4; i < 20; ++i) {
    const char c = id[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
  }
  return true;
}

/** Finds `"key":` (whitespace allowed) and returns a pointer to its value, or null. */
static const char* findKey(const char* json, const char* key) {
  const size_t k = strlen(key);
  for (const char* p = json ? strchr(json, '"') : nullptr; p; p = strchr(p + 1, '"')) {
    if (strncmp(p + 1, key, k) == 0 && p[1 + k] == '"') {
      const char* v = p + 2 + k;
      while (*v == ' ') ++v;
      if (*v != ':') continue;
      ++v;
      while (*v == ' ') ++v;
      return v;
    }
  }
  return nullptr;
}

bool SpaceIoTClient::jsonString(const char* json, const char* key, char* out, size_t cap) {
  if (!out || !cap) return false;
  out[0] = 0;
  const char* v = findKey(json, key);
  if (!v || *v != '"') return false;
  ++v;
  size_t n = 0;
  for (; *v && *v != '"'; ++v) {
    if (*v == '\\' || n + 1 >= cap) { out[0] = 0; return false; }  // escapes are never expected; too long = refuse
    out[n++] = *v;
  }
  if (*v != '"') { out[0] = 0; return false; }
  out[n] = 0;
  return true;
}

bool SpaceIoTClient::jsonNumber(const char* json, const char* key, float* out) {
  const char* v = findKey(json, key);
  if (!v || !((*v >= '0' && *v <= '9') || *v == '-')) return false;
  char* end = nullptr;
  double d = strtod(v, &end);
  if (end == v) return false;
  if (out) *out = (float)d;
  return true;
}

size_t SpaceIoTClient::formatFixed(char* out, size_t cap, float value, uint8_t decimals) {
  if (!out || !cap) return 0;
  if (decimals > 6) decimals = 6;
  if (!(value == value) || value > 2e9f || value < -2e9f) value = 0;  // NaN / out of range → 0
  uint32_t scale = 1;
  for (uint8_t i = 0; i < decimals; ++i) scale *= 10;
  const bool neg = value < 0;
  const float a = neg ? -value : value;
  const uint32_t whole = (uint32_t)a;
  uint32_t frac = (uint32_t)((a - (float)whole) * (float)scale + 0.5f);
  uint32_t w = whole;
  if (frac >= scale) { frac -= scale; ++w; }
  Writer wr(out, cap);
  if (neg && (w || frac)) wr.s("-");
  wr.u(w);
  if (decimals) {
    wr.s(".");
    char digits[7];
    for (int8_t i = (int8_t)decimals - 1; i >= 0; --i) { digits[i] = (char)('0' + frac % 10); frac /= 10; }
    digits[decimals] = 0;
    wr.s(digits);
  }
  return wr.ok ? wr.len : 0;
}

static uint8_t capCount(uint8_t n, uint8_t max) { return n > max ? max : n; }

size_t SpaceIoTClient::formatState(char* out, size_t cap, const SpaceIoTIoState& io, uint32_t uptimeS, const char* fw, int16_t rssiDbm) {
  // All counts 0 = an initializer for the original 4 DI / 4 DO / 2 AI / 2 AO layout.
  const bool legacy = !io.diCount && !io.doCount && !io.aiCount && !io.aoCount;
  const uint8_t nDi = legacy ? 4 : capCount(io.diCount, SPACEIOT_DI_MAX);
  const uint8_t nDo = legacy ? 4 : capCount(io.doCount, SPACEIOT_DO_MAX);
  const uint8_t nAi = legacy ? 2 : capCount(io.aiCount, SPACEIOT_AI_MAX);
  const uint8_t nAo = legacy ? 2 : capCount(io.aoCount, SPACEIOT_AO_MAX);
  Writer w(out, cap);
  w.p(F("{\"di\":["));
  for (uint8_t i = 0; i < nDi; ++i) { if (i) w.s(","); w.s(io.di[i] ? "1" : "0"); }
  w.p(F("],\"do\":["));
  for (uint8_t i = 0; i < nDo; ++i) { if (i) w.s(","); w.s(io.dout[i] ? "1" : "0"); }
  w.p(F("],\"ai_v\":["));
  for (uint8_t i = 0; i < nAi; ++i) { if (i) w.s(","); w.f(io.aiV[i], 3); }
  w.p(F("],\"ao_v\":["));
  for (uint8_t i = 0; i < nAo; ++i) { if (i) w.s(","); w.f(io.aoV[i], 2); }
  w.p(F("],\"uptime_s\":")).u(uptimeS).p(F(",\"fw\":\"")).s(fw && jsonSafe(fw) ? fw : "").p(F("\",\"proto\":")).u(SPACEIOT_PROTO_VERSION);
  if (rssiDbm <= -51 && rssiDbm >= -113) w.p(F(",\"csq\":")).u((uint32_t)((rssiDbm + 113) / 2)).p(F(",\"rssi_dbm\":")).i(rssiDbm);
  w.s("}");
  return w.ok ? w.len : 0;
}

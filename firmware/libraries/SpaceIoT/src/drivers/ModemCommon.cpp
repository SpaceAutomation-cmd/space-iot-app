#define SPACEIOT_LIBRARY_SOURCE 1
#include "ModemCommon.h"

namespace spaceiot_modem {

bool safeToken(const char* s, bool allowSpace) {
  if (!s || !*s) return false;
  for (; *s; ++s) {
    unsigned char c = (unsigned char)*s;
    if (c < 0x20 || c >= 0x7f || c == '"' || c == '\\' || (!allowSpace && c == ' ')) return false;
  }
  return true;
}

bool safeOptional(const char* s) { return !s || !*s || safeToken(s, true); }

size_t decimalLen(uint32_t v) {
  size_t n = 1;
  while (v >= 10) { v /= 10; ++n; }
  return n;
}

int probe(AtTransport& at) {
  int r = SPACEIOT_ERR_TIMEOUT;
  for (uint8_t i = 0; i < 10 && r != SPACEIOT_OK; ++i) r = at.start(F("AT")).exec(500);
  if (r != SPACEIOT_OK) return r;
  if ((r = at.start(F("ATE0")).exec(2000)) != SPACEIOT_OK) return r;
  at.start(F("AT+CMEE=1")).exec(2000);
  return SPACEIOT_OK;
}

int powerOn(SpaceIoTModem& modem, int pwrKeyPin, int statusPin, uint16_t pulseMs, uint32_t bootMs) {
  if (statusPin >= 0) pinMode((uint8_t)statusPin, INPUT);
  if (statusPin >= 0 && digitalRead((uint8_t)statusPin) == HIGH) return modem.begin();  // already on
  if (pwrKeyPin >= 0) {
    pinMode((uint8_t)pwrKeyPin, OUTPUT);
    digitalWrite((uint8_t)pwrKeyPin, HIGH);
    spaceiot::sleepMs(pulseMs);
    digitalWrite((uint8_t)pwrKeyPin, LOW);
  }
  const uint32_t start = spaceiot::nowMs();
  while ((uint32_t)(spaceiot::nowMs() - start) < bootMs) {
    if (statusPin < 0 || digitalRead((uint8_t)statusPin) == HIGH) {
      if (modem.begin() == SPACEIOT_OK) return SPACEIOT_OK;
    }
    spaceiot::sleepMs(500);
  }
  return SPACEIOT_ERR_TIMEOUT;
}

bool waitSim(AtTransport& at, uint32_t start, uint32_t timeoutMs) {
  while ((uint32_t)(spaceiot::nowMs() - start) < timeoutMs) {
    if (at.start(F("AT+CPIN?")).exec(5000, F("+CPIN:")) == SPACEIOT_OK && strstr(at.response(), "READY")) return true;
    spaceiot::sleepMs(1000);
  }
  return false;
}

bool registered(AtTransport& at, SPACEIOT_FLASH_STR query, SPACEIOT_FLASH_STR prefix) {
  int32_t stat = 0;
  return at.start(query).exec(3000, prefix) == SPACEIOT_OK && AtTransport::field(at.response(), 1, &stat) && (stat == 1 || stat == 5);
}

int readImei(AtTransport& at, SPACEIOT_FLASH_STR cmd, char* out, size_t cap) {
  if (!out || cap < 16) return SPACEIOT_ERR_INVALID_ARG;
  int r = at.start(cmd).exec(3000);
  if (r != SPACEIOT_OK) return r;
  const char* p = at.response();
  const char* colon = strchr(p, ':');
  if (colon) p = colon + 1;
  while (*p == ' ' || *p == '"') ++p;
  size_t n = 0;
  while (p[n] >= '0' && p[n] <= '9' && n < 15) { out[n] = p[n]; ++n; }
  out[n] = 0;
  const char end = p[n];
  return n == 15 && (end == 0 || end == '"' || end == ' ') ? SPACEIOT_OK : SPACEIOT_ERR_AT;
}

int readIccid(AtTransport& at, SPACEIOT_FLASH_STR cmd, SPACEIOT_FLASH_STR prefix, char* out, size_t cap) {
  if (!out || cap < 23) return SPACEIOT_ERR_INVALID_ARG;
  int r = at.start(cmd).exec(3000, prefix);
  if (r != SPACEIOT_OK) return r;
  const char* p = strchr(at.response(), ':');
  if (!p) return SPACEIOT_ERR_AT;
  ++p;
  while (*p == ' ' || *p == '"') ++p;
  size_t n = 0;
  for (; *p && n < 22; ++p) {
    if (*p >= '0' && *p <= '9') out[n++] = *p;
    else if (*p == 'F' || *p == 'f') continue;  // padding nibble
    else break;
  }
  out[n] = 0;
  return n >= 18 ? SPACEIOT_OK : SPACEIOT_ERR_NO_SIM;
}

int signalDbm(AtTransport& at, int16_t* dbm) {
  int32_t rssi = 99;
  int r = at.start(F("AT+CSQ")).exec(3000, F("+CSQ:"));
  if (r != SPACEIOT_OK) return r;
  if (!AtTransport::field(at.response(), 0, &rssi) || rssi < 0 || rssi > 31) return SPACEIOT_ERR_NO_NETWORK;
  if (dbm) *dbm = (int16_t)(-113 + 2 * rssi);
  return SPACEIOT_OK;
}

bool hasIpv4(const char* line) {
  // Find a.b.c.d (each 1–3 digits) that is not 0.0.0.0.
  for (const char* p = line; p && *p; ++p) {
    if (*p < '0' || *p > '9' || (p != line && p[-1] >= '0' && p[-1] <= '9')) continue;
    const char* q = p;
    uint8_t parts = 0;
    bool nonZero = false;
    for (;;) {
      uint8_t digits = 0;
      while (*q >= '0' && *q <= '9' && digits < 4) { if (*q != '0') nonZero = true; ++q; ++digits; }
      if (!digits || digits > 3) break;
      ++parts;
      if (parts == 4 || *q != '.') break;
      ++q;
    }
    if (parts == 4) return nonZero;
  }
  return false;
}

bool operatorSelected(AtTransport& at) {
  // +COPS: <mode>[,<format>,"<oper>"[,<AcT>]] — the operator is present once registered.
  return at.start(F("AT+COPS?")).exec(5000, F("+COPS:")) == SPACEIOT_OK && strchr(at.response(), '"') != nullptr;
}

bool lastNumber(const char* line, uint32_t* out) {
  if (!line) return false;
  const char* p = nullptr;
  for (const char* q = line; *q; ++q) if (*q == ':' || *q == ',') p = q;
  if (!p) return false;
  ++p;
  while (*p == ' ') ++p;
  if (*p < '0' || *p > '9') return false;
  uint32_t v = 0;
  while (*p >= '0' && *p <= '9') { v = v * 10 + (uint32_t)(*p - '0'); ++p; }
  if (out) *out = v;
  return true;
}

bool MessageRx::header(AtTransport& at, const char* line, SpaceIoTMessageHandler handler, void* ctx) {
  pending_ = false;
  const char* t = line ? strchr(line, '"') : nullptr;
  if (!t) return false;
  ++t;
  const char* e = strchr(t, '"');
  if (!e || e[1] != ',') return false;
  const char* p = e + 2;
  while (*p == ' ') ++p;
  if (*p < '0' || *p > '9') return false;
  uint32_t len = 0;
  while (*p >= '0' && *p <= '9') { len = len * 10 + (uint32_t)(*p - '0'); if (len > 65535) return false; ++p; }
  const size_t tl = (size_t)(e - t);
  topicOk_ = tl > 0 && tl < sizeof(topic_);
  if (topicOk_) { memcpy(topic_, t, tl); topic_[tl] = 0; }
  if (*p == ',') {  // payload on the same line
    const char* payload = p + 1;
    if (topicOk_ && strlen(payload) == len && handler) handler(ctx, topic_, payload, len);
    return true;
  }
  if (*p != 0) return false;
  if (len == 0) {
    if (topicOk_ && handler) handler(ctx, topic_, "", 0);
    return true;
  }
  pending_ = true;
  expect_ = (uint16_t)len;
  at.expectUrcData(1);
  return true;
}

bool MessageRx::data(const char* line, SpaceIoTMessageHandler handler, void* ctx) {
  if (!pending_) return false;
  pending_ = false;
  const size_t n = strlen(line);  // an over-long line arrives empty: dropped
  if (topicOk_ && n == expect_ && handler) handler(ctx, topic_, line, n);
  return true;
}

}  // namespace spaceiot_modem

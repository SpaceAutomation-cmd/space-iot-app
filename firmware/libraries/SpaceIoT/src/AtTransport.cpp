#define SPACEIOT_LIBRARY_SOURCE 1
#include "AtTransport.h"

const char* spaceiotErrorName(int code) {
  switch (code) {
    case SPACEIOT_OK: return "OK";
    case SPACEIOT_ERR_TIMEOUT: return "TIMEOUT";
    case SPACEIOT_ERR_AT: return "AT_ERROR";
    case SPACEIOT_ERR_NO_SIM: return "NO_SIM";
    case SPACEIOT_ERR_NO_NETWORK: return "NO_NETWORK";
    case SPACEIOT_ERR_TLS: return "TLS";
    case SPACEIOT_ERR_HTTP: return "HTTP";
    case SPACEIOT_ERR_MQTT: return "MQTT";
    case SPACEIOT_ERR_MQTT_AUTH: return "MQTT_AUTH";
    case SPACEIOT_ERR_OVERFLOW: return "OVERFLOW";
    case SPACEIOT_ERR_INVALID_ARG: return "INVALID_ARG";
    case SPACEIOT_ERR_NOT_CONNECTED: return "NOT_CONNECTED";
    case SPACEIOT_ERR_UNSUPPORTED: return "UNSUPPORTED";
    default: return "UNKNOWN";
  }
}

AtTransport::AtTransport(Stream& io)
    : io_(io), urc_(nullptr), urcCtx_(nullptr), urcList_(nullptr), urcData_(0), lineLen_(0), lineOverflow_(false), cmdLen_(0), cmdBad_(false), cmdOverflow_(false) {
  line_[0] = 0;
  cmd_[0] = 0;
  resp_[0] = 0;
}

void AtTransport::setUrcHandler(UrcHandler handler, void* ctx) {
  urc_ = handler;
  urcCtx_ = ctx;
}

bool AtTransport::expired(uint32_t deadline) { return (int32_t)(spaceiot::nowMs() - deadline) >= 0; }

// ── Command building ─────────────────────────────────────────────────────────

AtTransport& AtTransport::start(SPACEIOT_FLASH_STR text) {
  cmdLen_ = 0;
  cmd_[0] = 0;
  cmdBad_ = false;
  cmdOverflow_ = false;
  return add(text);
}

AtTransport& AtTransport::add(SPACEIOT_FLASH_STR text) {
  const char* p = reinterpret_cast<const char*>(text);
  for (size_t i = 0;; ++i) {
    char c = (char)pgm_read_byte(p + i);
    if (!c) break;
    if ((size_t)cmdLen_ + 1 >= sizeof(cmd_)) { cmdBad_ = cmdOverflow_ = true; break; }
    cmd_[cmdLen_++] = c;
  }
  cmd_[cmdLen_] = 0;
  return *this;
}

AtTransport& AtTransport::add(const char* text) {
  if (!text) return *this;
  for (; *text; ++text) {
    if ((size_t)cmdLen_ + 1 >= sizeof(cmd_)) { cmdBad_ = cmdOverflow_ = true; break; }
    cmd_[cmdLen_++] = *text;
  }
  cmd_[cmdLen_] = 0;
  return *this;
}

AtTransport& AtTransport::addQuoted(const char* text) {
  if (!text) text = "";
  for (const char* p = text; *p; ++p) {
    unsigned char c = (unsigned char)*p;
    if (c == '"' || c == '\\' || c < 0x20 || c == 0x7f) cmdBad_ = true;
  }
  add(F("\""));
  add(text);
  return add(F("\""));
}

AtTransport& AtTransport::addUInt(uint32_t value) {
  char digits[11];
  uint8_t n = 0;
  do { digits[n++] = (char)('0' + value % 10); value /= 10; } while (value && n < sizeof(digits));
  char text[11];
  for (uint8_t i = 0; i < n; ++i) text[i] = digits[n - 1 - i];
  text[n] = 0;
  return add(text);
}

bool AtTransport::send() {
  if (cmdBad_) return false;
  poll();  // URCs received before this command are not mistaken for its answer
  resp_[0] = 0;
  io_.write(reinterpret_cast<const uint8_t*>(cmd_), cmdLen_);
  io_.write((uint8_t)'\r');
  return true;
}

// ── Reading ──────────────────────────────────────────────────────────────────

bool AtTransport::readLine(uint32_t deadline) {
  for (;;) {
    while (io_.available() > 0) {
      int c = io_.read();
      if (c < 0) break;
      if (c == '\r') continue;
      if (c == '\n') {
        line_[lineLen_] = 0;
        bool complete = lineLen_ > 0 || lineOverflow_;
        bool overflow = lineOverflow_;
        lineLen_ = 0;
        lineOverflow_ = false;
        if (!complete) continue;          // blank line
        if (overflow) {                   // an over-long line is dropped, never half-parsed
          line_[0] = 0;
          if (urcData_) return true;      // claimed data line: the driver sees it was lost
          continue;
        }
        return true;
      }
      if ((size_t)lineLen_ + 1 < sizeof(line_)) line_[lineLen_++] = (char)c;
      else lineOverflow_ = true;
    }
    if (expired(deadline)) return false;
    spaceiot::idle();
  }
}

bool AtTransport::lineStarts(SPACEIOT_FLASH_STR prefix) const {
  if (!prefix) return false;
  const char* p = reinterpret_cast<const char*>(prefix);
  return strncmp_P(line_, p, strlen_P(p)) == 0;
}

AtTransport::LineKind AtTransport::classify() const {
  if (strcmp_P(line_, PSTR("OK")) == 0) return LINE_OK;
  if (strcmp_P(line_, PSTR("ERROR")) == 0 || strncmp_P(line_, PSTR("+CME ERROR"), 10) == 0 || strncmp_P(line_, PSTR("+CMS ERROR"), 10) == 0) return LINE_ERROR;
  return LINE_OTHER;
}

/** Lines the modem sends on its own (also in the middle of a command). */
bool AtTransport::isUrc() const {
#define SPACEIOT_URC(s) (strncmp_P(line_, PSTR(s), sizeof(s) - 1) == 0)
  return SPACEIOT_URC("+QMTRECV:") || SPACEIOT_URC("+QMTSTAT:") || SPACEIOT_URC("+QIURC:") || SPACEIOT_URC("+QMTPING:") ||
         SPACEIOT_URC("RDY") || SPACEIOT_URC("+CPIN: NOT") || SPACEIOT_URC("POWERED DOWN") || SPACEIOT_URC("+QIND:") || inUrcList();
#undef SPACEIOT_URC
}

bool AtTransport::inUrcList() const {
  if (!urcList_) return false;
  const char* p = reinterpret_cast<const char*>(urcList_);
  // Compare the line against each '|'-separated prefix of the flash list.
  size_t i = 0, start = 0;
  for (;;) {
    char c = (char)pgm_read_byte(p + i);
    if (c == '|' || c == 0) {
      size_t n = i - start, k = 0;
      while (k < n && line_[k] && line_[k] == (char)pgm_read_byte(p + start + k)) ++k;
      if (n && k == n) return true;
      if (!c) return false;
      start = i + 1;
    }
    ++i;
  }
}

bool AtTransport::takeUrcData() {
  if (!urcData_) return false;
  --urcData_;
  dispatchUrc();
  return true;
}

void AtTransport::dispatchUrc() {
  if (urc_) urc_(urcCtx_, line_);
}

void AtTransport::keep(const char* text) {
  strncpy(resp_, text, sizeof(resp_) - 1);
  resp_[sizeof(resp_) - 1] = 0;
}

void AtTransport::poll() {
  // Only complete lines are consumed; a partial line stays buffered for the next call.
  while (io_.available() > 0) {
    if (!readLine(spaceiot::nowMs())) return;
    if (takeUrcData()) continue;
    if (line_[0] == 'A' && line_[1] == 'T') continue;  // command echo
    if (classify() == LINE_OTHER) dispatchUrc();
  }
}

void AtTransport::drain() {
  while (io_.available() > 0) io_.read();
  lineLen_ = 0;
  lineOverflow_ = false;
}

int AtTransport::exec(uint32_t timeoutMs, SPACEIOT_FLASH_STR capture) {
  if (!send()) return refusal();
  const uint32_t deadline = spaceiot::nowMs() + timeoutMs;
  bool kept = false;
  while (readLine(deadline)) {
    if (takeUrcData()) continue;
    if (line_[0] == 'A' && line_[1] == 'T') continue;  // echo (before ATE0)
    LineKind k = classify();
    if (k == LINE_OK) return SPACEIOT_OK;
    if (k == LINE_ERROR) { keep(line_); return SPACEIOT_ERR_AT; }
    if (capture ? lineStarts(capture) : (!kept && !isUrc())) {
      if (!kept) keep(line_);
      kept = true;
      continue;
    }
    if (isUrc()) dispatchUrc();
  }
  return SPACEIOT_ERR_TIMEOUT;
}

int AtTransport::execUntil(uint32_t timeoutMs, SPACEIOT_FLASH_STR token) {
  if (!send()) return refusal();
  const uint32_t deadline = spaceiot::nowMs() + timeoutMs;
  while (readLine(deadline)) {
    if (takeUrcData()) continue;
    if (lineStarts(token)) { keep(line_); return SPACEIOT_OK; }
    if (classify() == LINE_ERROR) { keep(line_); return SPACEIOT_ERR_AT; }
    if (isUrc()) dispatchUrc();
  }
  return SPACEIOT_ERR_TIMEOUT;
}

int AtTransport::execPrompt(uint32_t timeoutMs) {
  if (!send()) return refusal();
  const uint32_t deadline = spaceiot::nowMs() + timeoutMs;
  // The prompt is "> " without a newline, so read characters, not lines.
  for (;;) {
    while (io_.available() > 0) {
      int c = io_.read();
      if (c == '>' && lineLen_ == 0) return SPACEIOT_OK;
      if (c == '\r') continue;
      if (c == '\n') {
        line_[lineLen_] = 0;
        bool any = lineLen_ > 0;
        lineLen_ = 0;
        if (!any) continue;
        if (takeUrcData()) continue;
        if (classify() == LINE_ERROR) { keep(line_); return SPACEIOT_ERR_AT; }
        if (isUrc()) dispatchUrc();
        continue;
      }
      if ((size_t)lineLen_ + 1 < sizeof(line_)) line_[lineLen_++] = (char)c;
    }
    if (expired(deadline)) return SPACEIOT_ERR_TIMEOUT;
    spaceiot::idle();
  }
}

int AtTransport::waitFor(SPACEIOT_FLASH_STR prefix, uint32_t timeoutMs) {
  const uint32_t deadline = spaceiot::nowMs() + timeoutMs;
  while (readLine(deadline)) {
    if (takeUrcData()) continue;
    if (lineStarts(prefix)) { keep(line_); return SPACEIOT_OK; }
    if (classify() == LINE_ERROR) { keep(line_); return SPACEIOT_ERR_AT; }
    if (isUrc()) dispatchUrc();
  }
  return SPACEIOT_ERR_TIMEOUT;
}

int AtTransport::waitOk(uint32_t timeoutMs) {
  const uint32_t deadline = spaceiot::nowMs() + timeoutMs;
  while (readLine(deadline)) {
    if (takeUrcData()) continue;
    LineKind k = classify();
    if (k == LINE_OK) return SPACEIOT_OK;
    if (k == LINE_ERROR) { keep(line_); return SPACEIOT_ERR_AT; }
    if (isUrc()) dispatchUrc();
  }
  return SPACEIOT_ERR_TIMEOUT;
}

void AtTransport::writeRaw(const char* data, size_t len) {
  if (data && len) io_.write(reinterpret_cast<const uint8_t*>(data), len);
}

void AtTransport::writeRawP(SPACEIOT_FLASH_STR text) {
  if (!text) return;
  const char* p = reinterpret_cast<const char*>(text);
  char chunk[16];
  for (size_t i = 0;;) {
    size_t n = 0;
    char c = 0;
    while (n < sizeof(chunk) && (c = (char)pgm_read_byte(p + i)) != 0) { chunk[n++] = c; ++i; }
    writeRaw(chunk, n);
    if (n < sizeof(chunk)) return;
  }
}

int AtTransport::readRawN(char* out, size_t cap, size_t want, size_t* stored, bool* truncated, uint32_t timeoutMs) {
  size_t got = 0, n = 0;
  const uint32_t deadline = spaceiot::nowMs() + timeoutMs;
  while (got < want) {
    while (got < want && io_.available() > 0) {
      int c = io_.read();
      if (c < 0) break;
      ++got;
      if (out && n + 1 < cap) out[n++] = (char)c;
    }
    if (got < want) {
      if (expired(deadline)) break;
      spaceiot::idle();
    }
  }
  if (out && cap) out[n] = 0;
  if (stored) *stored = n;
  const bool over = n < got;
  if (truncated) *truncated = over;
  if (got < want) return SPACEIOT_ERR_TIMEOUT;
  return over ? SPACEIOT_ERR_OVERFLOW : SPACEIOT_OK;
}

int AtTransport::readRawUntilOk(char* out, size_t cap, size_t* stored, bool* truncated, uint32_t timeoutMs) {
  static const char kEnd[] PROGMEM = "\r\nOK\r\n";
  const uint8_t endLen = sizeof(kEnd) - 1;
  // Delay ring: a byte is stored only once it can no longer be part of the terminator, so the
  // stored body never contains "\r\nOK\r\n", whether or not it fits.
  char ring[sizeof(kEnd)];
  uint8_t ringLen = 0;
  size_t n = 0;
  bool over = false;
  const uint32_t deadline = spaceiot::nowMs() + timeoutMs;
  for (;;) {
    while (io_.available() > 0) {
      int c = io_.read();
      if (c < 0) break;
      if (ringLen < endLen) {
        ring[ringLen++] = (char)c;
      } else {
        char old = ring[0];
        memmove(ring, ring + 1, endLen - 1);
        ring[endLen - 1] = (char)c;
        if (out && n + 1 < cap) out[n++] = old;
        else over = true;
      }
      if (ringLen == endLen && memcmp_P(ring, kEnd, endLen) == 0) {
        if (out && cap) out[n] = 0;
        if (stored) *stored = n;
        if (truncated) *truncated = over;
        return over ? SPACEIOT_ERR_OVERFLOW : SPACEIOT_OK;
      }
    }
    if (expired(deadline)) {
      for (uint8_t i = 0; i < ringLen; ++i) {
        if (out && n + 1 < cap) out[n++] = ring[i];
        else over = true;
      }
      if (out && cap) out[n] = 0;
      if (stored) *stored = n;
      if (truncated) *truncated = over;
      return SPACEIOT_ERR_TIMEOUT;
    }
    spaceiot::idle();
  }
}

bool AtTransport::field(const char* line, uint8_t index, int32_t* out) {
  const char* p = line ? strchr(line, ':') : nullptr;
  if (!p) return false;
  ++p;
  for (uint8_t i = 0; i < index; ++i) {
    p = strchr(p, ',');
    if (!p) return false;
    ++p;
  }
  while (*p == ' ') ++p;
  bool neg = false;
  if (*p == '-') { neg = true; ++p; }
  if (*p < '0' || *p > '9') return false;
  int32_t v = 0;
  while (*p >= '0' && *p <= '9') { v = v * 10 + (*p - '0'); ++p; }
  if (out) *out = neg ? -v : v;
  return true;
}

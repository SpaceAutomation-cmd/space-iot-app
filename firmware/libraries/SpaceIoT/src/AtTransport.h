// SpaceIoT — AT command transport over any Arduino Stream.
//
// * No heap: one line buffer, one command buffer and one captured-response buffer, all fixed
//   (sizes in SpaceIoTConfig.h; ~340 bytes on AVR).
// * Every wait has a deadline (millis() arithmetic is wrap-safe) and calls spaceiot::idle(), so a
//   silent or unplugged modem can never hang the sketch or starve a watchdog.
// * Unsolicited result codes (URCs: +QMTRECV, +QMTSTAT …) that arrive at any time — also while
//   a command is waiting for OK — go to the URC handler. The handler must not send AT commands.
// * Command text is never logged by the library (passwords and tokens travel in AT commands).
#pragma once

#include "SpaceIoTConfig.h"
#include "SpaceIoTModem.h"

class AtTransport {
 public:
  typedef void (*UrcHandler)(void* ctx, const char* line);

  explicit AtTransport(Stream& io);
  void setUrcHandler(UrcHandler handler, void* ctx);
  /** Extra URC prefixes of a driver, one flash string separated by '|' (e.g. F("+CMQTTRXSTART:|+CMQTTCONNLOST:")). */
  void setUrcPrefixes(SPACEIOT_FLASH_STR list) { urcList_ = list; }
  /**
   * The next `lines` lines are data that belongs to the URC just dispatched (SIMCom sends an
   * incoming topic and payload as bare lines): they go to the URC handler unclassified, also in
   * the middle of a command. An over-long data line arrives as an empty line (it was dropped).
   * Call it from the URC handler.
   */
  void expectUrcData(uint8_t lines) { urcData_ = lines; }

  // ── Building a command (appends to a fixed buffer; an overflow fails exec with ERR_OVERFLOW) ──
  AtTransport& start(SPACEIOT_FLASH_STR text);   // "AT+..." from flash (F())
  AtTransport& add(SPACEIOT_FLASH_STR text);
  AtTransport& add(const char* text);
  /** Appends "text" in double quotes. Quotes, backslashes and control characters are refused
   *  (they would break the AT syntax and could inject a second command). */
  AtTransport& addQuoted(const char* text);
  AtTransport& addUInt(uint32_t value);

  /**
   * Sends the built command and waits for OK / ERROR / +CME ERROR / +CMS ERROR.
   * capture: information line to keep in response() (e.g. F("+CSQ:")); null keeps the first
   * information line that is not a URC (AT+GSN answers bare digits).
   * Returns SPACEIOT_OK, SPACEIOT_ERR_AT, SPACEIOT_ERR_TIMEOUT or SPACEIOT_ERR_OVERFLOW.
   */
  int exec(uint32_t timeoutMs, SPACEIOT_FLASH_STR capture = nullptr);
  /** Sends the built command and waits for a line starting with `token` (e.g. F("CONNECT")). */
  int execUntil(uint32_t timeoutMs, SPACEIOT_FLASH_STR token);
  /** Sends the built command and waits for the '>' data prompt. */
  int execPrompt(uint32_t timeoutMs);
  /** Waits for a line starting with `prefix` (e.g. the +QMTOPEN result URC); it is kept in response(). */
  int waitFor(SPACEIOT_FLASH_STR prefix, uint32_t timeoutMs);
  /** Waits for the final OK (after raw data was written). */
  int waitOk(uint32_t timeoutMs);
  /** Writes raw bytes (payload after a prompt / CONNECT). */
  void writeRaw(const char* data, size_t len);
  /** Writes a flash string as raw bytes (e.g. a CA certificate kept in PROGMEM). */
  void writeRawP(SPACEIOT_FLASH_STR text);
  /**
   * Reads exactly `n` raw bytes (a length-announced body such as +HTTPREAD: <n>). Stores at most
   * cap-1 bytes, always NUL-terminated; the rest is drained. ERR_OVERFLOW when cut, ERR_TIMEOUT.
   */
  int readRawN(char* out, size_t cap, size_t n, size_t* stored, bool* truncated, uint32_t timeoutMs);
  /**
   * Reads raw bytes until "\r\nOK\r\n" (the end of an AT+QHTTPREAD body). Stores at most cap-1
   * bytes, always NUL-terminated; the rest is drained so the modem stays in sync.
   */
  int readRawUntilOk(char* out, size_t cap, size_t* stored, bool* truncated, uint32_t timeoutMs);
  /** Reads whatever the modem sent and dispatches complete lines as URCs. */
  void poll();
  /** Drops pending input (used before a new session). */
  void drain();

  const char* response() const { return resp_; }

  /** Parses the n-th (0-based) comma-separated integer after the ':' of a "+XXX: a,b,c" line. */
  static bool field(const char* line, uint8_t index, int32_t* out);

 private:
  enum LineKind : uint8_t { LINE_NONE, LINE_OK, LINE_ERROR, LINE_OTHER };
  bool readLine(uint32_t deadline);
  LineKind classify() const;
  bool lineStarts(SPACEIOT_FLASH_STR prefix) const;
  bool isUrc() const;
  bool inUrcList() const;
  /** A data line claimed with expectUrcData(): handed to the URC handler as is. */
  bool takeUrcData();
  void dispatchUrc();
  void keep(const char* text);
  bool send();
  /** Why a built command was not sent: too long, or an argument that would break the syntax. */
  int refusal() const { return cmdOverflow_ ? SPACEIOT_ERR_OVERFLOW : SPACEIOT_ERR_INVALID_ARG; }
  static bool expired(uint32_t deadline);

  Stream& io_;
  UrcHandler urc_;
  void* urcCtx_;
  SPACEIOT_FLASH_STR urcList_;
  uint8_t urcData_;
  char line_[SPACEIOT_AT_LINE_MAX];
  uint16_t lineLen_;
  bool lineOverflow_;
  char cmd_[SPACEIOT_CMD_MAX];
  uint16_t cmdLen_;
  bool cmdBad_;
  bool cmdOverflow_;
  char resp_[SPACEIOT_AT_RESP_MAX];
};

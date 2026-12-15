// SpaceIoT — helpers shared by the SIMCom, Fibocom and Neoway drivers (3GPP commands every module
// answers the same way, argument checks, power-on). The Quectel driver keeps its own copies so its
// behaviour stays exactly as tested.
#pragma once

#include "../AtTransport.h"
#include "../SpaceIoTModem.h"

namespace spaceiot_modem {

/** Printable ASCII without quotes, backslashes or CR/LF (and without spaces unless allowed). */
bool safeToken(const char* s, bool allowSpace);
/** Like safeToken, but an empty string is allowed (optional APN user / password). */
bool safeOptional(const char* s);
size_t decimalLen(uint32_t v);
/** AT until it answers (≤ 10 tries), ATE0 (no echo: secrets never come back), AT+CMEE=1 (optional). */
int probe(AtTransport& at);
/** PWRKEY pulse (HIGH through an NPN transistor = key pressed) and wait for `modem.begin()`. */
int powerOn(SpaceIoTModem& modem, int pwrKeyPin, int statusPin, uint16_t pulseMs, uint32_t bootMs);
/** AT+CPIN? until READY (or the deadline). */
bool waitSim(AtTransport& at, uint32_t start, uint32_t timeoutMs);
/** "+CxREG: <n>,<stat>" with stat 1 (home) or 5 (roaming). */
bool registered(AtTransport& at, SPACEIOT_FLASH_STR query, SPACEIOT_FLASH_STR prefix);
/** IMEI from `cmd` (AT+CGSN): bare digits or "+CGSN: <digits>". */
int readImei(AtTransport& at, SPACEIOT_FLASH_STR cmd, char* out, size_t cap);
/** ICCID from `cmd` answering "<prefix> <digits>[F]" (AT+CICCID / AT+CCID). */
int readIccid(AtTransport& at, SPACEIOT_FLASH_STR cmd, SPACEIOT_FLASH_STR prefix, char* out, size_t cap);
/** AT+CSQ → dBm. */
int signalDbm(AtTransport& at, int16_t* dbm);
/** The line holds a usable IPv4 address (a.b.c.d, not 0.0.0.0). */
bool hasIpv4(const char* line);
/** AT+COPS? (diagnostic; true when an operator is selected). */
bool operatorSelected(AtTransport& at);
/** Number after the last ':' or ',' of a line ("+HTTPREAD: DATA,64" → 64). */
bool lastNumber(const char* line, uint32_t* out);

/**
 * Incoming MQTT message announced as `+XXX: [<id>,]"<topic>",<len>[,<payload>]` (Fibocom +MQTTRECV,
 * Neoway +MQTTSUB). The payload is used in place when it follows on the same line, otherwise the
 * next line is claimed with AtTransport::expectUrcData(). The payload must be exactly <len> bytes
 * and the topic must fit; anything else is dropped (the backend times out an un-ACKed command).
 */
class MessageRx {
 public:
  MessageRx() : pending_(false), topicOk_(false), expect_(0) { topic_[0] = 0; }
  void reset() { pending_ = false; }
  /** Parses the announcement; false when the line is not one (e.g. a subscribe acknowledgement). */
  bool header(AtTransport& at, const char* line, SpaceIoTMessageHandler handler, void* ctx);
  /** The claimed payload line; false when no payload line was expected. */
  bool data(const char* line, SpaceIoTMessageHandler handler, void* ctx);

 private:
  bool pending_;
  bool topicOk_;
  uint16_t expect_;
  char topic_[SPACEIOT_TOPIC_MAX];
};

}  // namespace spaceiot_modem

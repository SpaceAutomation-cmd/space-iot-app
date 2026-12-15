// SpaceIoT — platform layer. On Arduino it is <Arduino.h>; on a host compiler (unit tests,
// SPACEIOT_HOST_TEST) it is a minimal, allocation-free stand-in for Stream, millis(), F() and
// the pin functions, so AtTransport and the drivers are tested unchanged on a PC.
#pragma once

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#if defined(ARDUINO)
#include <Arduino.h>
#if defined(__AVR__)
#include <avr/pgmspace.h>
#else
// 32-bit cores keep constants in flash anyway; not every core defines all of AVR's _P helpers.
#ifndef PSTR
#define PSTR(s) (s)
#endif
#ifndef pgm_read_byte
#define pgm_read_byte(p) (*(const uint8_t*)(p))
#endif
#ifndef strlen_P
#define strlen_P strlen
#endif
#ifndef strcmp_P
#define strcmp_P strcmp
#endif
#ifndef strncmp_P
#define strncmp_P strncmp
#endif
#ifndef memcmp_P
#define memcmp_P memcmp
#endif
#endif
#define SPACEIOT_FLASH_STR const __FlashStringHelper*
namespace spaceiot {
inline uint32_t nowMs() { return millis(); }
/** Called while waiting for the modem: lets the ESP32 / RP2040 schedulers and watchdogs run. */
inline void idle() { yield(); }
}  // namespace spaceiot

#else  // ── host build ────────────────────────────────────────────────────────────

#define PROGMEM
#define F(s) (reinterpret_cast<const __FlashStringHelper*>(s))
#define pgm_read_byte(p) (*(const uint8_t*)(p))
#define PSTR(s) (s)
#define strlen_P strlen
#define strncmp_P strncmp
#define strcmp_P strcmp
#define memcmp_P memcmp
#define INPUT 0x0
#define OUTPUT 0x1
#define INPUT_PULLUP 0x2
#define LOW 0x0
#define HIGH 0x1
class __FlashStringHelper;
#define SPACEIOT_FLASH_STR const __FlashStringHelper*

/** The part of Arduino's Stream the library uses. */
class Stream {
 public:
  virtual ~Stream() {}
  virtual int available() = 0;
  virtual int read() = 0;
  virtual size_t write(uint8_t b) = 0;
  virtual size_t write(const uint8_t* buf, size_t n) {
    size_t w = 0;
    while (w < n && write(buf[w])) ++w;
    return w;
  }
  virtual void flush() {}
};

// Provided by the host test (a fake clock and fake pins).
extern uint32_t spaceiot_host_millis();
extern void spaceiot_host_idle();
extern void spaceiot_host_pin_mode(uint8_t pin, uint8_t mode);
extern void spaceiot_host_digital_write(uint8_t pin, uint8_t value);
extern int spaceiot_host_digital_read(uint8_t pin);
inline void pinMode(uint8_t pin, uint8_t mode) { spaceiot_host_pin_mode(pin, mode); }
inline void digitalWrite(uint8_t pin, uint8_t value) { spaceiot_host_digital_write(pin, value); }
inline int digitalRead(uint8_t pin) { return spaceiot_host_digital_read(pin); }

namespace spaceiot {
inline uint32_t nowMs() { return spaceiot_host_millis(); }
inline void idle() { spaceiot_host_idle(); }
}  // namespace spaceiot
#endif

namespace spaceiot {
/** Waits `ms` while letting the scheduler run (never blocks the watchdog). */
inline void sleepMs(uint32_t ms) {
  const uint32_t start = nowMs();
  while ((uint32_t)(nowMs() - start) < ms) idle();
}
/** Length of a flash (F()) string. */
inline size_t flashLen(SPACEIOT_FLASH_STR s) {
  const char* p = reinterpret_cast<const char*>(s);
  size_t n = 0;
  while (pgm_read_byte(p + n)) ++n;
  return n;
}
/** Copies a flash string into a RAM buffer (always terminated). Returns the copied length. */
inline size_t flashCopy(char* dst, size_t cap, SPACEIOT_FLASH_STR s) {
  const char* p = reinterpret_cast<const char*>(s);
  size_t n = 0;
  if (!cap) return 0;
  for (char c; n + 1 < cap && (c = (char)pgm_read_byte(p + n)) != 0; ++n) dst[n] = c;
  dst[n] = 0;
  return n;
}
}  // namespace spaceiot

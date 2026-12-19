// Host build of a GENERATED starter sketch (frontend lib/firmwareTemplates.ts generateSketch) and
// its config.h (lib/boardProfiles.ts generateConfigH) against the real SpaceIoT library sources:
// minimal Arduino stand-ins, then the .ino itself. frontend/tests/ioProfiles.test.mjs builds one per
// I/O preset (Only AI, Only DI, Only DO, custom, standard) with
//   g++ -std=c++11 -Wall -Wextra -Werror -I<sketch dir> -I. -I../../../src -DSKETCH_INO=\"<sketch>.ino\"
//       sketch_host.cpp ../../../src/*.cpp ../../../src/drivers/*.cpp
// and runs it: setup(), a few loop() passes with a silent modem, then it prints the telemetry JSON
// of board.sample() ("STATE {...}") and the output pin levels so the test can check the shape.
#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include "SpaceIoTPlatform.h"

// ── Arduino stand-ins ────────────────────────────────────────────────────────
static uint32_t g_now = 0;
static int g_level[256];
static int g_adcMv[256];
static int g_analog[256];
uint32_t spaceiot_host_millis() { return g_now; }
void spaceiot_host_idle() { g_now += 5; }
void spaceiot_host_pin_mode(uint8_t, uint8_t) {}
void spaceiot_host_digital_write(uint8_t pin, uint8_t v) { g_level[pin] = v; }
int spaceiot_host_digital_read(uint8_t pin) { return g_level[pin]; }
inline uint32_t millis() { return g_now; }
inline void delay(uint32_t ms) { g_now += ms; }
inline int analogRead(uint32_t pin) { return g_analog[pin & 0xFF]; }
inline uint32_t analogReadMilliVolts(uint32_t pin) { return (uint32_t)g_adcMv[pin & 0xFF]; }
inline void analogWrite(uint32_t pin, int v) { g_analog[pin & 0xFF] = v; }
inline void dacWrite(uint32_t pin, uint8_t v) { g_analog[pin & 0xFF] = v; }
#define SERIAL_8N1 0x800001c
#define ESP_MAC_WIFI_STA 0
inline int esp_read_mac(uint8_t* m, int) { for (int i = 0; i < 6; ++i) m[i] = (uint8_t)(0x10 + i); return 0; }
#define A0 14
#define A1 15
#define A2 16
#define A3 17
#define A4 18
#define A5 19

/** print / println like Arduino's Print, into stdout (Serial) or nowhere (modem ports). */
class HostPrint {
 public:
  explicit HostPrint(bool echo = false) : echo_(echo) {}
  void print(const __FlashStringHelper* s) { out(reinterpret_cast<const char*>(s)); }
  void print(const char* s) { out(s); }
  void print(char c) { char b[2] = {c, 0}; out(b); }
  void print(unsigned char v) { num((unsigned long)v); }
  void print(int v) { char b[16]; snprintf(b, sizeof(b), "%d", v); out(b); }
  void print(unsigned int v) { num(v); }
  void print(long v) { char b[24]; snprintf(b, sizeof(b), "%ld", v); out(b); }
  void print(unsigned long v) { num(v); }
  void print(double v, int digits = 2) { char b[32]; snprintf(b, sizeof(b), "%.*f", digits, v); out(b); }
  template <typename T> void println(T v) { print(v); println(); }
  void println() { out("\n"); }
 protected:
  void num(unsigned long v) { char b[24]; snprintf(b, sizeof(b), "%lu", v); out(b); }
  void out(const char* s) { if (echo_) fputs(s, stdout); }
  bool echo_;
};
/** A modem port that never answers (connect attempts time out; the sketch keeps running). */
class HostPort : public Stream, public HostPrint {
 public:
  int available() override { return 0; }
  int read() override { return -1; }
  size_t write(uint8_t) override { return 1; }
  using Stream::write;
 protected:
  unsigned long baud_ = 0;
};
class HardwareSerial : public HostPort {
 public:
  explicit HardwareSerial(int) {}
  HardwareSerial(uint32_t rx, uint32_t tx) { (void)rx; (void)tx; }  // STM32 core
  HardwareSerial() {}
  void begin(unsigned long baud, uint32_t = SERIAL_8N1, int8_t = -1, int8_t = -1) { baud_ = baud; }
  void setRX(int) {}
  void setTX(int) {}
};
struct HostSerial : HostPrint {
  HostSerial() : HostPrint(true) {}
  void begin(unsigned long) {}
};
static HostSerial Serial;
static HardwareSerial Serial1, Serial2, Serial3;

// ── The generated sketch ─────────────────────────────────────────────────────
#ifndef SKETCH_INO
#error "pass -DSKETCH_INO=\"<name>.ino\" and -I<sketch folder>"
#endif
#include SKETCH_INO

int main() {
  for (int i = 0; i < 256; ++i) { g_level[i] = HIGH; g_adcMv[i] = 1650; g_analog[i] = 512; }  // outputs "on" before boot
  setup();
  for (int i = 0; i < 3; ++i) { loop(); g_now += 1000; }
  char json[400];
  const SpaceIoTIoState& s = board.sample();
  const size_t n = SpaceIoTClient::formatState(json, sizeof(json), s, 1, "host", 0);
  printf("\nSTATE %s\n", n ? json : "<overflow>");
  printf("COUNTS %d %d %d %d\n", (int)SPACEIOT_DI_COUNT, (int)SPACEIOT_DO_COUNT, (int)SPACEIOT_AI_COUNT, (int)SPACEIOT_AO_COUNT);
#if SPACEIOT_DO_COUNT > 0
  {
    const spaceiot_pin_t dos[SPACEIOT_DO_COUNT] = DO_PINS_INIT;
    const uint8_t lows[SPACEIOT_DO_COUNT] = DO_ACTIVE_LOW_INIT;
    for (int i = 0; i < SPACEIOT_DO_COUNT; ++i) {
      if (g_level[dos[i] & 0xFF] != (lows[i] ? HIGH : LOW)) { printf("FAIL DO%d not OFF after begin()\n", i + 1); return 1; }
    }
    const char* reject = nullptr;
    if (!SpaceIoTBoard::apply(&board, 'D', (uint8_t)(SPACEIOT_DO_COUNT - 1), 1.0f, &reject)) { printf("FAIL last DO refused\n"); return 1; }
  }
#endif
  {
    const char* reject = nullptr;
    if (SpaceIoTBoard::apply(&board, 'D', (uint8_t)SPACEIOT_DO_COUNT, 1.0f, &reject) || !reject || strcmp(reject, "bad_channel") != 0) {
      printf("FAIL DO beyond the board accepted\n");
      return 1;
    }
  }
  printf("SKETCH_OK\n");
  return 0;
}

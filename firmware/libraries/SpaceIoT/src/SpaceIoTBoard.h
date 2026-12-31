// SpaceIoT — the board described by the generated config.h: 0 to N channels of each type
// (SPACEIOT_DI_COUNT / SPACEIOT_DO_COUNT / SPACEIOT_AI_COUNT / SPACEIOT_AO_COUNT, at least one in
// total) wired as DI_PINS_INIT, DI_PULL_INIT, DI_ACTIVE_LOW_INIT, DO_PINS_INIT, DO_ACTIVE_LOW_INIT,
// AI_PINS_INIT, AO_PINS_INIT and scaled by AI_TERMINAL_SCALE. A type with count 0 has no pin list
// (no zero-length arrays). A config.h without the counts is the original 4 DI / 4 DO / 2 AI / 2 AO.
// Header-only: include it after config.h. Zero heap.
//
//   Safety: begin() drives every output to its OFF level before anything else runs; failsafe()
//   does it again after a link loss longer than FAILSAFE_AFTER_S (0 = hold the last state).
#pragma once

#include "SpaceIoT.h"

#if !defined(SPACEIOT_DI_COUNT) && !defined(DI_PINS_INIT)
#error "SpaceIoTBoard.h: include the generated config.h first."
#endif
// A config.h generated before 0-to-N I/O: the 4 DI / 4 DO / 2 AI / 2 AO board.
#ifndef SPACEIOT_DI_COUNT
#define SPACEIOT_DI_COUNT 4
#endif
#ifndef SPACEIOT_DO_COUNT
#define SPACEIOT_DO_COUNT 4
#endif
#ifndef SPACEIOT_AI_COUNT
#define SPACEIOT_AI_COUNT 2
#endif
#ifndef SPACEIOT_AO_COUNT
#define SPACEIOT_AO_COUNT 2
#endif
#if SPACEIOT_DI_COUNT < 0 || SPACEIOT_DO_COUNT < 0 || SPACEIOT_AI_COUNT < 0 || SPACEIOT_AO_COUNT < 0
#error "SpaceIoTBoard.h: channel counts cannot be negative."
#endif
#if SPACEIOT_DI_COUNT + SPACEIOT_DO_COUNT + SPACEIOT_AI_COUNT + SPACEIOT_AO_COUNT < 1
#error "SpaceIoTBoard.h: the board needs at least one I/O channel."
#endif
#if SPACEIOT_DI_COUNT > SPACEIOT_DI_MAX || SPACEIOT_DO_COUNT > SPACEIOT_DO_MAX || SPACEIOT_AI_COUNT > SPACEIOT_AI_MAX || SPACEIOT_AO_COUNT > SPACEIOT_AO_MAX
#error "SpaceIoTBoard.h: more channels than this MCU's SpaceIoT limits (SPACEIOT_*_MAX in SpaceIoT.h)."
#endif
#if (SPACEIOT_DI_COUNT > 0 && (!defined(DI_PINS_INIT) || !defined(DI_PULL_INIT) || !defined(DI_ACTIVE_LOW_INIT))) || \
    (SPACEIOT_DO_COUNT > 0 && (!defined(DO_PINS_INIT) || !defined(DO_ACTIVE_LOW_INIT))) || \
    (SPACEIOT_AI_COUNT > 0 && !defined(AI_PINS_INIT)) || (SPACEIOT_AO_COUNT > 0 && !defined(AO_PINS_INIT))
#error "SpaceIoTBoard.h: config.h is missing the pin list of a configured channel type; regenerate it."
#endif

#ifndef AO_FULL_SCALE_V
#if defined(SPACEIOT_MCU_ATMEGA328P) || defined(SPACEIOT_MCU_ATMEGA2560) || defined(SPACEIOT_MCU_RA4M1)
#define AO_FULL_SCALE_V 5.0f   // PWM / DAC at the 5 V logic level
#else
#define AO_FULL_SCALE_V 3.3f
#endif
#endif
#ifndef AI_ADC_REF_V
#if defined(SPACEIOT_MCU_ATMEGA328P) || defined(SPACEIOT_MCU_ATMEGA2560) || defined(SPACEIOT_MCU_RA4M1)
#define AI_ADC_REF_V 5.0f
#elif defined(SPACEIOT_MCU_ESP8266)
#define AI_ADC_REF_V 1.0f      // bare ESP8266 A0 range (NodeMCU boards divide 3.3 V down to it)
#else
#define AI_ADC_REF_V 3.3f
#endif
#endif
#ifndef FAILSAFE_AFTER_S
#define FAILSAFE_AFTER_S 300
#endif

#if defined(__AVR__)
typedef uint8_t spaceiot_pin_t;
#else
typedef uint32_t spaceiot_pin_t;   // STM32 / RP2040 pin names can exceed 255
#endif

class SpaceIoTBoard {
 public:
  /** Outputs OFF first, then inputs. Call at the very top of setup(). */
  void begin() {
#if SPACEIOT_DO_COUNT > 0
    for (uint8_t i = 0; i < SPACEIOT_DO_COUNT; ++i) { pinMode(kDo[i], OUTPUT); writeDo(i, false); }
#endif
#if SPACEIOT_AO_COUNT > 0
    for (uint8_t i = 0; i < SPACEIOT_AO_COUNT; ++i) { pinMode(kAo[i], OUTPUT); writeAo(i, 0.0f); }
#endif
#if SPACEIOT_DI_COUNT > 0
    for (uint8_t i = 0; i < SPACEIOT_DI_COUNT; ++i) {
#if defined(INPUT_PULLDOWN)
      pinMode(kDi[i], kDiPull[i] == DI_PULL_UP ? INPUT_PULLUP : kDiPull[i] == DI_PULL_DOWN ? INPUT_PULLDOWN : INPUT);
#else
      pinMode(kDi[i], kDiPull[i] == DI_PULL_UP ? INPUT_PULLUP : INPUT);  // no internal pull-down (validated in SpaceIoT)
#endif
    }
#endif
  }

  /** Sets DO `i` (0-based); false when the board has no such output. */
  bool writeDo(uint8_t i, bool on) {
#if SPACEIOT_DO_COUNT > 0
    if (i >= SPACEIOT_DO_COUNT) return false;
    digitalWrite(kDo[i], (on != (kDoActiveLow[i] != 0)) ? HIGH : LOW);
    state_.dout[i] = on ? 1 : 0;
    return true;
#else
    (void)i;
    (void)on;
    return false;
#endif
  }

  /** Sets AO `i` (0-based) in volts (clamped to 0..AO_FULL_SCALE_V); false when there is no such output. */
  bool writeAo(uint8_t i, float volts) {
#if SPACEIOT_AO_COUNT > 0
    if (i >= SPACEIOT_AO_COUNT) return false;
    if (!(volts >= 0.0f)) volts = 0.0f;
    if (volts > AO_FULL_SCALE_V) volts = AO_FULL_SCALE_V;
    const int code = (int)(volts / AO_FULL_SCALE_V * 255.0f + 0.5f);
#if defined(SPACEIOT_MCU_ESP32)
    dacWrite(kAo[i], (uint8_t)code);   // GPIO 25 / 26 DAC (validated in SpaceIoT)
#else
    analogWrite(kAo[i], code);         // PWM (or the RA4M1 / STM32F407 DAC through analogWrite)
#endif
    state_.aoV[i] = code / 255.0f * AO_FULL_SCALE_V;
    return true;
#else
    (void)i;
    (void)volts;
    return false;
#endif
  }

  void allSafe() {
#if SPACEIOT_DO_COUNT > 0
    for (uint8_t i = 0; i < SPACEIOT_DO_COUNT; ++i) writeDo(i, false);
#endif
#if SPACEIOT_AO_COUNT > 0
    for (uint8_t i = 0; i < SPACEIOT_AO_COUNT; ++i) writeAo(i, 0.0f);
#endif
  }

  /** Reads DI and AI into the state that publishState() sends. */
  const SpaceIoTIoState& sample() {
#if SPACEIOT_DI_COUNT > 0
    for (uint8_t i = 0; i < SPACEIOT_DI_COUNT; ++i) state_.di[i] = ((digitalRead(kDi[i]) == HIGH) != (kDiActiveLow[i] != 0)) ? 1 : 0;
#endif
#if SPACEIOT_AI_COUNT > 0
    for (uint8_t i = 0; i < SPACEIOT_AI_COUNT; ++i) {
#if defined(SPACEIOT_FAMILY_ESP32)
      const float v = analogReadMilliVolts(kAi[i]) / 1000.0f;
#else
      const float v = analogRead(kAi[i]) * (AI_ADC_REF_V / 1023.0f);
#endif
      state_.aiV[i] = v * AI_TERMINAL_SCALE[i];
    }
#endif
    return state_;
  }

  /** Call every loop with the link state; drives outputs safe after FAILSAFE_AFTER_S offline. */
  void failsafe(bool linkUp) {
    if (linkUp) { offlineSince_ = 0; tripped_ = false; return; }
    if (FAILSAFE_AFTER_S == 0 || tripped_) return;
    const uint32_t now = millis();
    if (!offlineSince_) { offlineSince_ = now ? now : 1; return; }  // 0 means "link up"; the count starts at the next call
    if ((uint32_t)(now - offlineSince_) >= (uint32_t)FAILSAFE_AFTER_S * 1000UL) { allSafe(); tripped_ = true; }
  }

  /** SpaceIoTClient command handler: applies DO / AO; a channel the board does not have is "bad_channel". */
  static bool apply(void* ctx, char kind, uint8_t index, float value, const char** reject) {
    SpaceIoTBoard* b = static_cast<SpaceIoTBoard*>(ctx);
    const bool ok = kind == 'D' ? b->writeDo(index, value == 1.0f) : kind == 'A' ? b->writeAo(index, value) : false;
    if (!ok) *reject = "bad_channel";
    return ok;
  }

  const SpaceIoTIoState& state() const { return state_; }

 private:
#if SPACEIOT_DI_COUNT > 0
  const spaceiot_pin_t kDi[SPACEIOT_DI_COUNT] = DI_PINS_INIT;
  const uint8_t kDiPull[SPACEIOT_DI_COUNT] = DI_PULL_INIT;
  const uint8_t kDiActiveLow[SPACEIOT_DI_COUNT] = DI_ACTIVE_LOW_INIT;
#endif
#if SPACEIOT_DO_COUNT > 0
  const spaceiot_pin_t kDo[SPACEIOT_DO_COUNT] = DO_PINS_INIT;
  const uint8_t kDoActiveLow[SPACEIOT_DO_COUNT] = DO_ACTIVE_LOW_INIT;
#endif
#if SPACEIOT_AI_COUNT > 0
  const spaceiot_pin_t kAi[SPACEIOT_AI_COUNT] = AI_PINS_INIT;
#endif
#if SPACEIOT_AO_COUNT > 0
  const spaceiot_pin_t kAo[SPACEIOT_AO_COUNT] = AO_PINS_INIT;
#endif
  SpaceIoTIoState state_ = {{0}, {0}, {0.0f}, {0.0f}, SPACEIOT_DI_COUNT, SPACEIOT_DO_COUNT, SPACEIOT_AI_COUNT, SPACEIOT_AO_COUNT};
  uint32_t offlineSince_ = 0;
  bool tripped_ = false;
};

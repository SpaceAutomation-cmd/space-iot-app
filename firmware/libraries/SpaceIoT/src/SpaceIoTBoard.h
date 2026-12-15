// SpaceIoT — the 4 DI / 4 DO / 2 AI / 2 AO board described by the generated config.h
// (DI_PINS_INIT, DI_PULL_INIT, DI_ACTIVE_LOW_INIT, DO_PINS_INIT, DO_ACTIVE_LOW_INIT,
// AI_PINS_INIT, AO_PINS_INIT, AI_TERMINAL_SCALE). Header-only: include it after config.h.
//
//   Safety: begin() drives every output to its OFF level before anything else runs; failsafe()
//   does it again after a link loss longer than FAILSAFE_AFTER_S (0 = hold the last state).
#pragma once

#include "SpaceIoT.h"

#ifndef DI_PINS_INIT
#error "SpaceIoTBoard.h: include the generated config.h first."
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
    for (uint8_t i = 0; i < 4; ++i) { pinMode(kDo[i], OUTPUT); writeDo(i, false); }
    for (uint8_t i = 0; i < 2; ++i) { pinMode(kAo[i], OUTPUT); writeAo(i, 0.0f); }
    for (uint8_t i = 0; i < 4; ++i) {
#if defined(INPUT_PULLDOWN)
      pinMode(kDi[i], kDiPull[i] == DI_PULL_UP ? INPUT_PULLUP : kDiPull[i] == DI_PULL_DOWN ? INPUT_PULLDOWN : INPUT);
#else
      pinMode(kDi[i], kDiPull[i] == DI_PULL_UP ? INPUT_PULLUP : INPUT);  // no internal pull-down (validated in SpaceIoT)
#endif
    }
  }

  void writeDo(uint8_t i, bool on) {
    if (i >= 4) return;
    digitalWrite(kDo[i], (on != (kDoActiveLow[i] != 0)) ? HIGH : LOW);
    state_.dout[i] = on ? 1 : 0;
  }

  void writeAo(uint8_t i, float volts) {
    if (i >= 2) return;
    if (!(volts >= 0.0f)) volts = 0.0f;
    if (volts > AO_FULL_SCALE_V) volts = AO_FULL_SCALE_V;
    const int code = (int)(volts / AO_FULL_SCALE_V * 255.0f + 0.5f);
#if defined(SPACEIOT_MCU_ESP32)
    dacWrite(kAo[i], (uint8_t)code);   // GPIO 25 / 26 DAC (validated in SpaceIoT)
#else
    analogWrite(kAo[i], code);         // PWM (or the RA4M1 / STM32F407 DAC through analogWrite)
#endif
    state_.aoV[i] = code / 255.0f * AO_FULL_SCALE_V;
  }

  void allSafe() {
    for (uint8_t i = 0; i < 4; ++i) writeDo(i, false);
    for (uint8_t i = 0; i < 2; ++i) writeAo(i, 0.0f);
  }

  /** Reads DI and AI into the state that publishState() sends. */
  const SpaceIoTIoState& sample() {
    for (uint8_t i = 0; i < 4; ++i) state_.di[i] = ((digitalRead(kDi[i]) == HIGH) != (kDiActiveLow[i] != 0)) ? 1 : 0;
    for (uint8_t i = 0; i < 2; ++i) {
#if defined(SPACEIOT_FAMILY_ESP32)
      const float v = analogReadMilliVolts(kAi[i]) / 1000.0f;
#else
      const float v = analogRead(kAi[i]) * (AI_ADC_REF_V / 1023.0f);
#endif
      state_.aiV[i] = v * AI_TERMINAL_SCALE[i];
    }
    return state_;
  }

  /** Call every loop with the link state; drives outputs safe after FAILSAFE_AFTER_S offline. */
  void failsafe(bool linkUp) {
    if (linkUp) { offlineSince_ = 0; tripped_ = false; return; }
    if (FAILSAFE_AFTER_S == 0 || tripped_) return;
    const uint32_t now = millis();
    if (!offlineSince_) offlineSince_ = now ? now : 1;
    if ((uint32_t)(now - offlineSince_) >= (uint32_t)FAILSAFE_AFTER_S * 1000UL) { allSafe(); tripped_ = true; }
  }

  /** SpaceIoTClient command handler: applies DO / AO. */
  static bool apply(void* ctx, char kind, uint8_t index, float value, const char** reject) {
    SpaceIoTBoard* b = static_cast<SpaceIoTBoard*>(ctx);
    if (kind == 'D') b->writeDo(index, value == 1.0f);
    else if (kind == 'A') b->writeAo(index, value);
    else { *reject = "bad_channel"; return false; }
    return true;
  }

  const SpaceIoTIoState& state() const { return state_; }

 private:
  const spaceiot_pin_t kDi[4] = DI_PINS_INIT;
  const uint8_t kDiPull[4] = DI_PULL_INIT;
  const uint8_t kDiActiveLow[4] = DI_ACTIVE_LOW_INIT;
  const spaceiot_pin_t kDo[4] = DO_PINS_INIT;
  const uint8_t kDoActiveLow[4] = DO_ACTIVE_LOW_INIT;
  const spaceiot_pin_t kAi[2] = AI_PINS_INIT;
  const spaceiot_pin_t kAo[2] = AO_PINS_INIT;
  SpaceIoTIoState state_ = {{0, 0, 0, 0}, {0, 0, 0, 0}, {0.0f, 0.0f}, {0.0f, 0.0f}};
  uint32_t offlineSince_ = 0;
  bool tripped_ = false;
};

// Output safety shared by the ESP32 sketches (audit F-02, F-03, F-05). Keep it next to the sketch.
//
//  - OfflineFailsafe      outputs go off after a time without a server connection
//  - planValvePins        when a valve pin map sent by the server may be applied
//  - valveOffDue          when a valve's timed ON is over, also while it reports FAULT
//  - ResetButton          short hold = setup network, long hold = erase everything
//  - beginOutput          drives the OFF level before the pin becomes an output
//  - beginWatchdog        task watchdog on ESP32 core 2.x and 3.x
//
// The first four are plain C++ and have host tests (esp32/host_tests/safety_test.cpp).
#pragma once
#include <stdint.h>

// Seconds without a server connection before outputs go off. Override in device_secrets.h.
#ifndef SPACEIOT_FAILSAFE_AFTER_S
#define SPACEIOT_FAILSAFE_AFTER_S 300
#endif
static_assert(SPACEIOT_FAILSAFE_AFTER_S > 0 && SPACEIOT_FAILSAFE_AFTER_S <= 86400, "SPACEIOT_FAILSAFE_AFTER_S must be 1-86400 seconds");

// Longer than the slowest blocking call (TCP connect + TLS handshake + MQTT CONNECT).
#define SPACEIOT_WATCHDOG_S 120

namespace spaceiot {

/** Reports true once when the link has been down for `limitMs`; the link coming back re-arms it. */
class OfflineFailsafe {
 public:
  explicit OfflineFailsafe(uint32_t limitMs) : limitMs_(limitMs) {}
  bool update(bool linkUp, uint32_t now) {
    if (linkUp) { offline_ = false; tripped_ = false; return false; }
    if (!offline_) { offline_ = true; since_ = now; return false; }
    if (tripped_ || (uint32_t)(now - since_) < limitMs_) return false;
    tripped_ = true;
    return true;
  }

 private:
  uint32_t limitMs_;
  uint32_t since_ = 0;
  bool offline_ = false;
  bool tripped_ = false;
};

/** An ESP32 GPIO that can drive a relay: not flash (6-11), serial (1, 3), boot mode (0), input-only (34-39) or missing. */
inline bool isRelayPin(int pin) {
  if (pin == 2 || pin == 4 || pin == 5) return true;
  return (pin >= 12 && pin <= 19) || (pin >= 21 && pin <= 23) || (pin >= 25 && pin <= 27) || pin == 32 || pin == 33;
}

/** Four different relay pins. */
inline bool validValvePins(const int pins[4]) {
  for (int i = 0; i < 4; i++) {
    if (!isRelayPin(pins[i])) return false;
    for (int j = 0; j < i; j++) if (pins[i] == pins[j]) return false;
  }
  return true;
}

enum PinPlan { PINS_KEEP, PINS_REJECT, PINS_WAIT, PINS_APPLY };

/** What to do with a pin map from the server. Never moves pins while a valve is energised. */
inline PinPlan planValvePins(const int current[4], const int wanted[4], bool anyEnergised) {
  if (!validValvePins(wanted)) return PINS_REJECT;
  bool same = true;
  for (int i = 0; i < 4; i++) if (current[i] != wanted[i]) same = false;
  if (same) return PINS_KEEP;
  return anyEnergised ? PINS_WAIT : PINS_APPLY;
}

/**
 * True when an energised valve must be switched off: its timer ran out, or it was on for `maxOnMs` (0 = no limit).
 * `energised` is "not OFF": a FAULT alarm leaves the relay on, so it must never stop the timer.
 */
inline bool valveOffDue(bool energised, bool timerArmed, uint32_t deadline, uint32_t onSince, uint32_t maxOnMs, uint32_t now) {
  if (!energised) return false;
  if (timerArmed && (int32_t)(now - deadline) >= 0) return true;   // signed difference: safe across the 49-day millis() wrap
  return maxOnMs > 0 && (uint32_t)(now - onSince) >= maxOnMs;
}

enum ButtonAction { BUTTON_NONE, BUTTON_SETUP, BUTTON_ERASE };

/** Hold 3 s and release = open the setup network. Hold 10 s = erase Wi-Fi and device details. */
class ResetButton {
 public:
  ButtonAction update(bool pressed, uint32_t now) {
    if (pressed) {
      if (!down_) { down_ = true; erased_ = false; since_ = now; }
      if (!erased_ && (uint32_t)(now - since_) >= 10000) { erased_ = true; return BUTTON_ERASE; }
      return BUTTON_NONE;
    }
    const bool setup = down_ && !erased_ && (uint32_t)(now - since_) >= 3000;
    down_ = false;
    return setup ? BUTTON_SETUP : BUTTON_NONE;
  }

 private:
  uint32_t since_ = 0;
  bool down_ = false;
  bool erased_ = false;
};

}  // namespace spaceiot

#ifdef ARDUINO
#include <Arduino.h>
#include <driver/gpio.h>
#include <esp_task_wdt.h>

namespace spaceiot {

/** Sets `level` before enabling the output, so an active-LOW relay does not click on at boot. */
inline void beginOutput(int pin, int level) {
  gpio_set_level((gpio_num_t)pin, level);
  pinMode(pin, OUTPUT);
  digitalWrite(pin, level);
}

/** Restarts the ESP32 when the calling task has not called feedWatchdog() for SPACEIOT_WATCHDOG_S. */
inline void beginWatchdog() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  esp_task_wdt_config_t cfg = {};
  cfg.timeout_ms = SPACEIOT_WATCHDOG_S * 1000;
  cfg.trigger_panic = true;
  if (esp_task_wdt_reconfigure(&cfg) != ESP_OK) esp_task_wdt_init(&cfg);
#else
  esp_task_wdt_init(SPACEIOT_WATCHDOG_S, true);
#endif
  esp_task_wdt_add(NULL);
}

inline void feedWatchdog() { esp_task_wdt_reset(); }

}  // namespace spaceiot
#endif  // ARDUINO

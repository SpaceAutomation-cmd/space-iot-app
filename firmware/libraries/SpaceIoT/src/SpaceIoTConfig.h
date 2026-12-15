// SpaceIoT — compile-time configuration.
//
// 1. Buffer sizes: chosen from the toolchain (__AVR__), so the library's own .cpp files — which
//    Arduino compiles WITHOUT the sketch's config.h — agree with the sketch.
// 2. Hardware selection (sketch side only): the generated config.h defines exactly one
//    SPACEIOT_MCU_<ID> and one SPACEIOT_MODEM_<ID> (frontend/src/lib/hardwareCatalog.ts,
//    catalogMacro). SpaceIoT.h turns them into the modem driver and the storage backend, and
//    refuses to build a config.h made for another board family.
#pragma once

// ── 1. Buffers (bytes). AVR keeps the library's static RAM around 800 bytes (README "Memory").
#if defined(__AVR__)
#ifndef SPACEIOT_AT_LINE_MAX
#define SPACEIOT_AT_LINE_MAX 160   // one modem line (a +QMTRECV carrying a command fits)
#endif
#ifndef SPACEIOT_AT_RESP_MAX
#define SPACEIOT_AT_RESP_MAX 48    // the captured information line of the last command
#endif
#ifndef SPACEIOT_CMD_MAX
#define SPACEIOT_CMD_MAX 176       // one AT command (CMQTTCONNECT: a 51-char host + 29-char password)
#endif
#ifndef SPACEIOT_TOPIC_MAX
#define SPACEIOT_TOPIC_MAX 48      // an incoming topic held until its payload line (SIMCom / Fibocom / Neoway)
#endif
#else
#ifndef SPACEIOT_AT_LINE_MAX
#define SPACEIOT_AT_LINE_MAX 512
#endif
#ifndef SPACEIOT_AT_RESP_MAX
#define SPACEIOT_AT_RESP_MAX 160
#endif
#ifndef SPACEIOT_CMD_MAX
#define SPACEIOT_CMD_MAX 256
#endif
#ifndef SPACEIOT_TOPIC_MAX
#define SPACEIOT_TOPIC_MAX 128
#endif
#endif

// ── 2. Hardware selection (not evaluated inside the library's own sources) ────
#if !defined(SPACEIOT_LIBRARY_SOURCE)

#if defined(SPACEIOT_MCU_ESP32) || defined(SPACEIOT_MCU_ESP32_S3) || defined(SPACEIOT_MCU_ESP32_C3)
#define SPACEIOT_FAMILY_ESP32 1
#define SPACEIOT_HAS_WIFI_MAC 1
#elif defined(SPACEIOT_MCU_ESP8266)
#define SPACEIOT_FAMILY_ESP8266 1
#define SPACEIOT_HAS_WIFI_MAC 1
#elif defined(SPACEIOT_MCU_ATMEGA328P) || defined(SPACEIOT_MCU_ATMEGA2560)
#define SPACEIOT_FAMILY_AVR 1
#define SPACEIOT_HAS_WIFI_MAC 0
#elif defined(SPACEIOT_MCU_STM32F103C8) || defined(SPACEIOT_MCU_STM32F407)
#define SPACEIOT_FAMILY_STM32 1
#define SPACEIOT_HAS_WIFI_MAC 0
#elif defined(SPACEIOT_MCU_RP2040)
#define SPACEIOT_FAMILY_RP2040 1
#define SPACEIOT_HAS_WIFI_MAC 0
#elif defined(SPACEIOT_MCU_RA4M1)
#define SPACEIOT_FAMILY_RENESAS 1
#define SPACEIOT_HAS_WIFI_MAC 0
#elif defined(SPACEIOT_HOST_TEST)
#define SPACEIOT_FAMILY_HOST 1
#define SPACEIOT_HAS_WIFI_MAC 0
#else
#error "SpaceIoT: define one SPACEIOT_MCU_* (generate config.h in SpaceIoT and #include it before <SpaceIoT.h>)."
#endif

// A config.h generated for another board family must not build (pins would be wrong).
#if defined(ARDUINO)
#if defined(SPACEIOT_FAMILY_AVR) && !defined(__AVR__)
#error "SpaceIoT: this config.h is for an ATmega board; select that board in the IDE or regenerate config.h."
#elif defined(SPACEIOT_FAMILY_ESP32) && !defined(ARDUINO_ARCH_ESP32)
#error "SpaceIoT: this config.h is for an ESP32 board; select that board in the IDE or regenerate config.h."
#elif defined(SPACEIOT_FAMILY_ESP8266) && !defined(ARDUINO_ARCH_ESP8266)
#error "SpaceIoT: this config.h is for an ESP8266 board; select that board in the IDE or regenerate config.h."
#elif defined(SPACEIOT_FAMILY_STM32) && !defined(ARDUINO_ARCH_STM32)
#error "SpaceIoT: this config.h is for an STM32 board; select that board in the IDE or regenerate config.h."
#elif defined(SPACEIOT_FAMILY_RP2040) && !defined(ARDUINO_ARCH_RP2040)
#error "SpaceIoT: this config.h is for an RP2040 board; select that board in the IDE or regenerate config.h."
#elif defined(SPACEIOT_FAMILY_RENESAS) && !defined(ARDUINO_ARCH_RENESAS) && !defined(ARDUINO_ARCH_RENESAS_UNO)
#error "SpaceIoT: this config.h is for a Renesas RA4M1 board; select that board in the IDE or regenerate config.h."
#endif
#endif

#if defined(SPACEIOT_MODEM_EC200U_CN) || defined(SPACEIOT_MODEM_EC200A) || defined(SPACEIOT_MODEM_EC25) || defined(SPACEIOT_MODEM_EG25_G)
#define SPACEIOT_DRIVER_QUECTEL 1
#elif defined(SPACEIOT_MODEM_SIM7600G_H) || defined(SPACEIOT_MODEM_SIM7600E_H) || defined(SPACEIOT_MODEM_A7670E) || defined(SPACEIOT_MODEM_A7672S)
#define SPACEIOT_DRIVER_SIMCOM 1
#elif defined(SPACEIOT_MODEM_L610)
#define SPACEIOT_DRIVER_FIBOCOM 1
#elif defined(SPACEIOT_MODEM_NL668)
#define SPACEIOT_DRIVER_NEOWAY 1
#elif defined(SPACEIOT_HOST_TEST)
#define SPACEIOT_DRIVER_QUECTEL 1
#else
#error "SpaceIoT: define one SPACEIOT_MODEM_* (generate config.h in SpaceIoT)."
#endif

#endif  // !SPACEIOT_LIBRARY_SOURCE

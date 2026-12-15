// SpaceIoT — where the controller keeps the credentials it received at zero-touch bootstrap.
//
//   ESP32 family   Preferences / NVS, namespace "spaceiot" — the same keys as the production
//                  sketch firmware/spaceiot_4g_io_controller (ctrl_id, mqtt_pw, mqtt_host, mqtt_port)
//   AVR, STM32, Renesas, ESP8266, RP2040
//                  EEPROM (emulated in flash on STM32 / ESP8266 / RP2040), one record with a magic
//                  number and a CRC-8, written only when it changes (EEPROM wear)
//   host tests     RAM
//
// Header-only and chosen by the toolchain, so the sketch decides what is compiled in.
#pragma once

#include "SpaceIoTPlatform.h"

#if defined(__AVR__)
#define SPACEIOT_HOST_MAX 40
#else
#define SPACEIOT_HOST_MAX 64
#endif

struct SpaceIoTCredentials {
  char ctrlId[24];           // c4g- + 16 hex
  char mqttPassword[65];     // 16–64 characters
  char mqttHost[SPACEIOT_HOST_MAX];
  uint16_t mqttPort;
};

class StorageAdapter {
 public:
  virtual ~StorageAdapter() {}
  /** True when a complete, valid record was read. */
  virtual bool load(SpaceIoTCredentials& out) = 0;
  virtual bool save(const SpaceIoTCredentials& in) = 0;
  virtual void clear() = 0;
};

/** Volatile storage: host tests, or boards that must re-bootstrap after every power cycle. */
class RamStorage : public StorageAdapter {
 public:
  RamStorage() : valid_(false) { memset(&data_, 0, sizeof(data_)); }
  bool load(SpaceIoTCredentials& out) override {
    if (!valid_) return false;
    out = data_;
    return true;
  }
  bool save(const SpaceIoTCredentials& in) override {
    data_ = in;
    valid_ = true;
    return true;
  }
  void clear() override {
    memset(&data_, 0, sizeof(data_));
    valid_ = false;
  }

 private:
  SpaceIoTCredentials data_;
  bool valid_;
};

#if defined(ARDUINO_ARCH_ESP32)
#include <Preferences.h>

class NvsStorage : public StorageAdapter {
 public:
  bool load(SpaceIoTCredentials& out) override {
    Preferences p;
    if (!p.begin("spaceiot", true)) return false;
    memset(&out, 0, sizeof(out));
    size_t id = p.getString("ctrl_id", out.ctrlId, sizeof(out.ctrlId));
    size_t pw = p.getString("mqtt_pw", out.mqttPassword, sizeof(out.mqttPassword));
    p.getString("mqtt_host", out.mqttHost, sizeof(out.mqttHost));
    out.mqttPort = p.getUShort("mqtt_port", 0);
    p.end();
    return id > 1 && pw > 16;  // lengths include the terminator
  }
  bool save(const SpaceIoTCredentials& in) override {
    Preferences p;
    if (!p.begin("spaceiot", false)) return false;
    bool ok = p.putString("ctrl_id", in.ctrlId) > 0 && p.putString("mqtt_pw", in.mqttPassword) > 0;
    if (in.mqttHost[0]) p.putString("mqtt_host", in.mqttHost); else p.remove("mqtt_host");
    if (in.mqttPort) p.putUShort("mqtt_port", in.mqttPort); else p.remove("mqtt_port");
    p.end();
    return ok;
  }
  void clear() override {
    Preferences p;
    if (!p.begin("spaceiot", false)) return;
    p.remove("ctrl_id");
    p.remove("mqtt_pw");
    p.remove("mqtt_host");
    p.remove("mqtt_port");
    p.end();
  }
};
typedef NvsStorage SpaceIoTDefaultStorage;

#elif defined(ARDUINO)
#include <EEPROM.h>

class EepromStorage : public StorageAdapter {
 public:
  /** `offset`: first EEPROM byte used (the record takes sizeof(Record) bytes). */
  explicit EepromStorage(uint16_t offset = 0) : offset_(offset) {}
  bool load(SpaceIoTCredentials& out) override {
    begin();
    Record r;
    EEPROM.get(offset_, r);
    if (r.magic != kMagic || r.crc != crc8(r.data)) return false;
    r.data.ctrlId[sizeof(r.data.ctrlId) - 1] = 0;
    r.data.mqttPassword[sizeof(r.data.mqttPassword) - 1] = 0;
    r.data.mqttHost[sizeof(r.data.mqttHost) - 1] = 0;
    out = r.data;
    return out.ctrlId[0] != 0 && strlen(out.mqttPassword) >= 16;
  }
  bool save(const SpaceIoTCredentials& in) override {
    begin();
    Record r;
    r.magic = kMagic;
    r.data = in;
    r.crc = crc8(r.data);
    EEPROM.put(offset_, r);  // put() only rewrites bytes that changed
    return commit();
  }
  void clear() override {
    begin();
    uint16_t zero = 0;
    EEPROM.put(offset_, zero);
    commit();
  }

 private:
  static const uint16_t kMagic = 0x5349;  // "SI"
  struct Record {
    uint16_t magic;
    SpaceIoTCredentials data;
    uint8_t crc;
  };
  static uint8_t crc8(const SpaceIoTCredentials& d) {
    const uint8_t* p = reinterpret_cast<const uint8_t*>(&d);
    uint8_t crc = 0;
    for (size_t i = 0; i < sizeof(d); ++i) {
      crc ^= p[i];
      for (uint8_t b = 0; b < 8; ++b) crc = (crc & 0x80) ? (uint8_t)((crc << 1) ^ 0x07) : (uint8_t)(crc << 1);
    }
    return crc;
  }
  void begin() {
#if defined(ARDUINO_ARCH_ESP8266) || defined(ARDUINO_ARCH_RP2040)
    EEPROM.begin(offset_ + sizeof(Record));
#endif
  }
  bool commit() {
#if defined(ARDUINO_ARCH_ESP8266) || defined(ARDUINO_ARCH_RP2040)
    return EEPROM.commit();
#else
    return true;
#endif
  }
  uint16_t offset_;
};
typedef EepromStorage SpaceIoTDefaultStorage;

#else
typedef RamStorage SpaceIoTDefaultStorage;
#endif

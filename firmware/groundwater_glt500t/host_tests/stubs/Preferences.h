// Host stand-in for the ESP32 Preferences (NVS) library, for tests/glt500t_nvs_test.cpp.
//
// One in-memory NVS shared by every Preferences object (like the flash partition). Each put is atomic
// per key, as on ESP-IDF NVS. Test hooks:
//   HostNvs::cutAfter(n)   the next n puts succeed, then "power is cut": every later put returns 0
//                          and stores nothing (until HostNvs::powerOn())
//   HostNvs::failBegin     begin() fails (NVS partition not usable)
//   HostNvs::raw(ns, key)  the stored bytes, to corrupt them
#pragma once
#include <map>
#include <string>
#include <vector>
#include <stdint.h>
#include <string.h>

struct HostNvs {
  static std::map<std::string, std::vector<uint8_t>>& store() { static std::map<std::string, std::vector<uint8_t>> s; return s; }
  static int& remaining() { static int r = -1; return r; }
  static bool& failBegin() { static bool f = false; return f; }
  static int& writes() { static int w = 0; return w; }
  static void wipe() { store().clear(); remaining() = -1; failBegin() = false; writes() = 0; }
  static void cutAfter(int n) { remaining() = n; }
  static void powerOn() { remaining() = -1; }
  static std::string id(const std::string& ns, const char* key) { return ns + "/" + key; }
  static std::vector<uint8_t>* raw(const std::string& ns, const char* key) {
    auto it = store().find(id(ns, key));
    return it == store().end() ? nullptr : &it->second;
  }
};

class Preferences {
 public:
  bool begin(const char* ns, bool readOnly = false) {
    if (HostNvs::failBegin() || strlen(ns) > 15) return false;
    ns_ = ns; ro_ = readOnly; open_ = true;
    return true;
  }
  void end() { open_ = false; }
  bool isKey(const char* key) { return open_ && HostNvs::store().count(HostNvs::id(ns_, key)) > 0; }
  size_t putFloat(const char* key, float v) { return put(key, &v, sizeof v); }
  size_t putUInt(const char* key, uint32_t v) { return put(key, &v, sizeof v); }
  size_t putBool(const char* key, bool v) { uint8_t b = v ? 1 : 0; return put(key, &b, 1); }
  size_t putBytes(const char* key, const void* v, size_t len) { return put(key, v, len); }
  float getFloat(const char* key, float d = 0) { float v; return get(key, &v, sizeof v) ? v : d; }
  uint32_t getUInt(const char* key, uint32_t d = 0) { uint32_t v; return get(key, &v, sizeof v) ? v : d; }
  bool getBool(const char* key, bool d = false) { uint8_t v; return get(key, &v, 1) ? v != 0 : d; }
  size_t getBytesLength(const char* key) { auto* r = HostNvs::raw(ns_, key); return open_ && r ? r->size() : 0; }
  size_t getBytes(const char* key, void* buf, size_t len) {
    auto* r = HostNvs::raw(ns_, key);
    if (!open_ || !r || r->size() > len) return 0;
    memcpy(buf, r->data(), r->size());
    return r->size();
  }
  bool remove(const char* key) { return open_ && !ro_ && HostNvs::store().erase(HostNvs::id(ns_, key)) > 0; }

 private:
  size_t put(const char* key, const void* v, size_t len) {
    if (!open_ || ro_ || strlen(key) > 15) return 0;
    if (HostNvs::remaining() == 0) return 0;                 // power cut: nothing reaches flash
    if (HostNvs::remaining() > 0) HostNvs::remaining()--;
    const uint8_t* b = static_cast<const uint8_t*>(v);
    HostNvs::store()[HostNvs::id(ns_, key)] = std::vector<uint8_t>(b, b + len);
    HostNvs::writes()++;
    return len;
  }
  bool get(const char* key, void* out, size_t len) {
    auto* r = HostNvs::raw(ns_, key);
    if (!open_ || !r || r->size() != len) return false;
    memcpy(out, r->data(), len);
    return true;
  }
  std::string ns_;
  bool ro_ = false, open_ = false;
};

// GLT500T submersible level sensor: calibration, BGL and fault detection for ESP32 (Arduino core).
//
// Header-only, ready to include in the groundwater controller sketch. It does NOT read the ADC, touch
// any pin, relay or other sensor channel: the sketch passes in the probe voltage it already measures.
//
// Same rules as the SCADA dashboard and the API (keep all three identical):
//   backend/src/services/glt500tCalibration.ts          (canonical)
//   frontend/public/ground-monitoring/glt500t-calibration.js
// backend/src/__tests__/groundCalibration.test.ts compares every GLT500T_* constant below with them.
//
//   factory:  H = ((V - 0.501) / (2.5 - 0.501)) * 60
//   field:    H = ((V - V0) / (V1 - V0)) * H1      offsetV = V0 - 0.501, gainMPerV = H1 / (V1 - V0)
//   BGL = installDepthM - H                        (negative = water above ground level, not clamped)
//
// Factory constants live in flash (constexpr) and are never written. Only the field calibration and
// the installation are kept in NVS (Preferences namespace "glt500t"): profile, v0, v1, h1, depth,
// range (must equal the factory range), verified.
//
// Usage:
//   #include "glt500t_calibration.h"
//   glt500t::Calibration cal;            glt500t::RollingWindow win;
//   void setup() { glt500t::load(cal); }
//   void loop()  { float v = readProbeVolts();               // your existing ADC code
//                  win.add(v, millis());
//                  glt500t::Reading r = glt500t::evaluate(v, cal, win, true, millis());
//                  if (r.valid) publish(r.bglM); else publishFaults(r.faults); }
//   MQTT command "GLT500T_CAL={json}" (sent by the dashboard): glt500t::handleCommand(payload, cal)
#pragma once

#include <Arduino.h>
#include <Preferences.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

namespace glt500t {

// ---- Sensor specification (flash, immutable) --------------------------------------------------
static constexpr const char* GLT500T_SENSOR_MODEL = "GLT500T";
static constexpr float GLT500T_SENSOR_RANGE_M = 60.0f;
static constexpr float GLT500T_FACTORY_ZERO_V = 0.501f;
static constexpr float GLT500T_FACTORY_FULL_SCALE_V = 2.5f;
static constexpr float GLT500T_SUPPLY_MIN_V = 3.0f;
static constexpr float GLT500T_SUPPLY_MAX_V = 5.0f;
static constexpr float GLT500T_SUPPLY_TOLERANCE_V = 0.1f;
static constexpr float GLT500T_DEFAULT_INSTALLATION_DEPTH_M = 50.0f;
static constexpr float GLT500T_DEFAULT_CABLE_LENGTH_M = 50.0f;
static constexpr float GLT500T_MAX_INSTALLATION_DEPTH_M = 1000.0f;
static constexpr float GLT500T_ELECTRICAL_MIN_V = 0.2f;
static constexpr float GLT500T_ELECTRICAL_MAX_V = 3.1f;
static constexpr float GLT500T_ADC_FULL_SCALE_V = 3.3f;
static constexpr float GLT500T_RAIL_MARGIN_V = 0.05f;
static constexpr float GLT500T_ZERO_DEVIATION_WARN_V = 0.05f;
static constexpr float GLT500T_DRY_NOISE_MARGIN_V = 0.02f;
static constexpr float GLT500T_MIN_SPAN_DELTA_V = 0.05f;
static constexpr float GLT500T_GAIN_TOLERANCE = 0.5f;
static constexpr uint32_t GLT500T_STABILITY_WINDOW_MS = 60000;
static constexpr uint8_t GLT500T_STABILITY_MIN_SAMPLES = 5;
static constexpr float GLT500T_UNSTABLE_STDDEV_V = 0.01f;
static constexpr uint8_t GLT500T_DISCONNECT_MIN_SAMPLES = 5;
static constexpr float GLT500T_DISCONNECT_FLAT_STDDEV_V = 0.005f;

static constexpr float FACTORY_GAIN_M_PER_V = GLT500T_SENSOR_RANGE_M / (GLT500T_FACTORY_FULL_SCALE_V - GLT500T_FACTORY_ZERO_V);

enum Profile : uint8_t { PROFILE_FACTORY = 0, PROFILE_FIELD = 1 };

// Validation errors (bit flags); codes match the API's error codes.
enum ValidationError : uint16_t {
  ERR_NONE = 0,
  ERR_PROFILE_INVALID = 1u << 0,
  ERR_DEPTH_INVALID = 1u << 1,
  ERR_ZERO_MISSING = 1u << 2,
  ERR_ZERO_OUT_OF_BAND = 1u << 3,
  ERR_SPAN_MISSING = 1u << 4,
  ERR_SPAN_OUT_OF_BAND = 1u << 5,
  ERR_HEAD_INVALID = 1u << 6,
  ERR_HEAD_OUT_OF_RANGE = 1u << 7,
  ERR_ZERO_SPAN_REVERSED = 1u << 8,
  ERR_SPAN_TOO_SMALL = 1u << 9,
  ERR_RANGE_MISMATCH = 1u << 10,
};

// Reading faults (bit flags); names match the dashboard's fault codes.
enum Fault : uint16_t {
  FAULT_NONE = 0,
  FAULT_SENSOR_OFFLINE = 1u << 0,
  FAULT_NO_DATA = 1u << 1,
  FAULT_INVALID_CALIBRATION = 1u << 2,
  FAULT_ZERO_SPAN_REVERSED = 1u << 3,
  FAULT_SENSOR_DISCONNECTED = 1u << 4,
  FAULT_ADC_BELOW_LIMIT = 1u << 5,
  FAULT_ADC_ABOVE_LIMIT = 1u << 6,
  FAULT_OUTPUT_UNSTABLE = 1u << 7,
  FAULT_OUT_OF_RANGE_PRESSURE = 1u << 8,
  FAULT_HYDROSTATIC_CONTACT_LOSS = 1u << 9,
  FAULT_BELOW_ZERO_UNVERIFIED = 1u << 10,
};

enum Warning : uint16_t {
  WARN_NONE = 0,
  WARN_AT_ZERO_WITHIN_NOISE = 1u << 0,
  WARN_WATER_ABOVE_GROUND = 1u << 1,
  WARN_ZERO_DEVIATION = 1u << 2,
};

struct Calibration {
  Profile profile = PROFILE_FACTORY;
  float v0 = NAN;           // actual zero voltage (open air)
  float v1 = NAN;           // actual span voltage at h1
  float h1 = NAN;           // known reference head, m of water
  float installDepthM = GLT500T_DEFAULT_INSTALLATION_DEPTH_M;
  float rangeM = GLT500T_SENSOR_RANGE_M;
  bool verified = false;    // calibrationStatus VALID (saved and confirmed by an operator)
};

struct Coefficients {
  bool ok = false;
  Profile profile = PROFILE_FACTORY;
  float zeroV = NAN, spanV = NAN, spanHeadM = NAN, gainMPerV = NAN, offsetV = NAN;
};

struct Reading {
  bool valid = false;
  float headM = NAN;
  float bglM = NAN;
  bool aboveGround = false;
  uint16_t faults = FAULT_NONE;
  uint16_t warnings = WARN_NONE;
};

inline bool inBand(float v) { return v >= GLT500T_ELECTRICAL_MIN_V && v <= GLT500T_ELECTRICAL_MAX_V; }
inline bool isNum(float v) { return !isnan(v) && !isinf(v); }

// ---- Rolling window (stability and the disconnected signature) ---------------------------------
class RollingWindow {
 public:
  static constexpr uint8_t CAPACITY = 32;
  void add(float v, uint32_t tMs) {
    v_[head_] = v; t_[head_] = tMs;
    head_ = (head_ + 1) % CAPACITY;
    if (count_ < CAPACITY) count_++;
  }
  void clear() { count_ = 0; head_ = 0; }
  // Samples within the window, oldest first; returns how many were written to out (max n).
  uint8_t recent(uint32_t nowMs, float* out, uint8_t n) const {
    uint8_t k = 0;
    for (uint8_t i = 0; i < count_ && k < n; i++) {
      uint8_t idx = (head_ + CAPACITY - count_ + i) % CAPACITY;
      if (isNum(v_[idx]) && (uint32_t)(nowMs - t_[idx]) <= GLT500T_STABILITY_WINDOW_MS) out[k++] = v_[idx];
    }
    return k;
  }
 private:
  float v_[CAPACITY] = {};
  uint32_t t_[CAPACITY] = {};
  uint8_t head_ = 0, count_ = 0;
};

inline void stats(const float* vs, uint8_t n, float& mean, float& stddev) {
  mean = NAN; stddev = NAN;
  if (!n) return;
  double s = 0; for (uint8_t i = 0; i < n; i++) s += vs[i];
  double m = s / n, q = 0;
  for (uint8_t i = 0; i < n; i++) q += (vs[i] - m) * (vs[i] - m);
  mean = (float)m; stddev = (float)sqrt(q / n);
}

// ---- Validation, coefficients, maths ------------------------------------------------------------
inline uint16_t validate(const Calibration& c) {
  uint16_t e = ERR_NONE;
  if (c.profile != PROFILE_FACTORY && c.profile != PROFILE_FIELD) e |= ERR_PROFILE_INVALID;
  if (!isNum(c.installDepthM) || c.installDepthM <= 0 || c.installDepthM > GLT500T_MAX_INSTALLATION_DEPTH_M) e |= ERR_DEPTH_INVALID;
  if (c.rangeM != GLT500T_SENSOR_RANGE_M) e |= ERR_RANGE_MISMATCH;
  bool fieldGiven = c.profile == PROFILE_FIELD || isNum(c.v0) || isNum(c.v1) || isNum(c.h1);
  if (fieldGiven) {
    if (!isNum(c.v0)) e |= ERR_ZERO_MISSING; else if (!inBand(c.v0)) e |= ERR_ZERO_OUT_OF_BAND;
    if (!isNum(c.v1)) e |= ERR_SPAN_MISSING; else if (!inBand(c.v1)) e |= ERR_SPAN_OUT_OF_BAND;
    if (!isNum(c.h1) || c.h1 <= 0) e |= ERR_HEAD_INVALID; else if (c.h1 > GLT500T_SENSOR_RANGE_M) e |= ERR_HEAD_OUT_OF_RANGE;
    if (isNum(c.v0) && isNum(c.v1)) {
      if (c.v0 >= c.v1) e |= ERR_ZERO_SPAN_REVERSED;
      else if (c.v1 - c.v0 < GLT500T_MIN_SPAN_DELTA_V) e |= ERR_SPAN_TOO_SMALL;
    }
  }
  return e;
}

// Coefficients of the ACTIVE profile only (factory and field are never mixed).
inline Coefficients coefficients(const Calibration& c) {
  Coefficients k;
  if (c.profile == PROFILE_FACTORY) {
    k.ok = true; k.profile = PROFILE_FACTORY;
    k.zeroV = GLT500T_FACTORY_ZERO_V; k.spanV = GLT500T_FACTORY_FULL_SCALE_V; k.spanHeadM = GLT500T_SENSOR_RANGE_M;
    k.gainMPerV = FACTORY_GAIN_M_PER_V; k.offsetV = 0;
    return k;
  }
  if (c.profile == PROFILE_FIELD) {
    if (!isNum(c.v0) || !isNum(c.v1) || !isNum(c.h1) || c.h1 <= 0 || c.h1 > GLT500T_SENSOR_RANGE_M ||
        c.v1 - c.v0 < GLT500T_MIN_SPAN_DELTA_V || !inBand(c.v0) || !inBand(c.v1)) return k;
    k.ok = true; k.profile = PROFILE_FIELD;
    k.zeroV = c.v0; k.spanV = c.v1; k.spanHeadM = c.h1;
    k.gainMPerV = c.h1 / (c.v1 - c.v0); k.offsetV = c.v0 - GLT500T_FACTORY_ZERO_V;
  }
  return k;
}

inline float headFromVoltage(float v, const Coefficients& k) { return ((v - k.zeroV) / (k.spanV - k.zeroV)) * k.spanHeadM; }
inline float bglFromHead(float installDepthM, float headM) { return installDepthM - headM; }
inline bool zeroDeviationSignificant(float v0) { return fabsf(v0 - GLT500T_FACTORY_ZERO_V) > GLT500T_ZERO_DEVIATION_WARN_V; }

inline int8_t atRail(float v) {
  if (v <= GLT500T_RAIL_MARGIN_V) return -1;
  if (v >= GLT500T_ADC_FULL_SCALE_V - GLT500T_RAIL_MARGIN_V) return 1;
  return 0;
}

// One reading → head, BGL and faults. `online` = false when the sensor/controller is known offline.
inline Reading evaluate(float v, const Calibration& c, const RollingWindow& win, bool online, uint32_t nowMs) {
  Reading r;
  if (!online) { r.faults |= FAULT_SENSOR_OFFLINE; return r; }
  if (!isNum(v)) { r.faults |= FAULT_NO_DATA; return r; }
  Coefficients k = coefficients(c);
  if (!k.ok) {
    bool reversed = c.profile == PROFILE_FIELD && isNum(c.v0) && isNum(c.v1) && c.v0 >= c.v1;
    r.faults |= reversed ? FAULT_ZERO_SPAN_REVERSED : FAULT_INVALID_CALIBRATION;
    return r;
  }
  float vs[RollingWindow::CAPACITY];
  uint8_t n = win.recent(nowMs, vs, RollingWindow::CAPACITY);
  int8_t rail = atRail(v);
  bool sustainedRail = false;
  if (rail != 0 && n >= GLT500T_DISCONNECT_MIN_SAMPLES) {
    const float* tail = vs + (n - GLT500T_DISCONNECT_MIN_SAMPLES);
    sustainedRail = true;
    for (uint8_t i = 0; i < GLT500T_DISCONNECT_MIN_SAMPLES; i++) if (atRail(tail[i]) != rail) sustainedRail = false;
    float m, sd; stats(tail, GLT500T_DISCONNECT_MIN_SAMPLES, m, sd);
    if (sd > GLT500T_DISCONNECT_FLAT_STDDEV_V) sustainedRail = false;
  }
  if (sustainedRail) r.faults |= FAULT_SENSOR_DISCONNECTED;
  else if (v < GLT500T_ELECTRICAL_MIN_V) r.faults |= FAULT_ADC_BELOW_LIMIT;
  else if (v > GLT500T_ELECTRICAL_MAX_V) r.faults |= FAULT_ADC_ABOVE_LIMIT;

  float mean, sd; stats(vs, n, mean, sd);
  if (!sustainedRail && n >= GLT500T_STABILITY_MIN_SAMPLES && sd > GLT500T_UNSTABLE_STDDEV_V) r.faults |= FAULT_OUTPUT_UNSTABLE;

  const uint16_t electrical = FAULT_SENSOR_DISCONNECTED | FAULT_ADC_BELOW_LIMIT | FAULT_ADC_ABOVE_LIMIT;
  if (!(r.faults & electrical)) {
    float h = headFromVoltage(v, k);
    if (h > GLT500T_SENSOR_RANGE_M) r.faults |= FAULT_OUT_OF_RANGE_PRESSURE;
    else if (v < k.zeroV - GLT500T_DRY_NOISE_MARGIN_V) r.faults |= c.verified ? FAULT_HYDROSTATIC_CONTACT_LOSS : FAULT_BELOW_ZERO_UNVERIFIED;
    else {
      if (h < 0) { r.warnings |= WARN_AT_ZERO_WITHIN_NOISE; h = 0; }
      r.headM = h;
      r.bglM = bglFromHead(isNum(c.installDepthM) ? c.installDepthM : GLT500T_DEFAULT_INSTALLATION_DEPTH_M, h);
      if (r.bglM < 0) { r.aboveGround = true; r.warnings |= WARN_WATER_ABOVE_GROUND; }
    }
  }
  if (c.profile == PROFILE_FIELD && isNum(c.v0) && zeroDeviationSignificant(c.v0)) r.warnings |= WARN_ZERO_DEVIATION;
  if (r.faults) { r.headM = NAN; r.bglM = NAN; r.aboveGround = false; return r; }
  r.valid = true;
  return r;
}

// ---- NVS (Preferences) ----------------------------------------------------------------------------
static constexpr const char* NVS_NAMESPACE = "glt500t";

// Loads the stored calibration; keeps factory defaults (and returns false) if none or invalid.
inline bool load(Calibration& out) {
  Preferences p;
  Calibration c;
  if (!p.begin(NVS_NAMESPACE, true)) { out = c; return false; }
  bool present = p.isKey("profile");
  if (present) {
    c.profile = (Profile)p.getUChar("profile", PROFILE_FACTORY);
    c.v0 = p.getFloat("v0", NAN);
    c.v1 = p.getFloat("v1", NAN);
    c.h1 = p.getFloat("h1", NAN);
    c.installDepthM = p.getFloat("depth", GLT500T_DEFAULT_INSTALLATION_DEPTH_M);
    c.rangeM = p.getFloat("range", GLT500T_SENSOR_RANGE_M);
    c.verified = p.getBool("verified", false);
  }
  p.end();
  if (!present || validate(c) != ERR_NONE) { out = Calibration(); return false; }
  out = c;
  return true;
}

// Stores a calibration that passes validate(); returns false (nothing written) otherwise.
inline bool save(const Calibration& c) {
  if (validate(c) != ERR_NONE) return false;
  Preferences p;
  if (!p.begin(NVS_NAMESPACE, false)) return false;
  p.putUChar("profile", (uint8_t)c.profile);
  p.putFloat("v0", c.v0);
  p.putFloat("v1", c.v1);
  p.putFloat("h1", c.h1);
  p.putFloat("depth", c.installDepthM);
  p.putFloat("range", GLT500T_SENSOR_RANGE_M);
  p.putBool("verified", c.verified);
  p.end();
  return true;
}

// Restore factory calibration: field points removed, installation depth kept, not verified.
inline bool restoreFactory(Calibration& c) {
  Calibration f;
  f.installDepthM = c.installDepthM;
  if (!save(f)) return false;
  c = f;
  return true;
}

// ---- JSON (same keys as the dashboard's toDeviceConfig) ---------------------------------------------
// {"model":"GLT500T","profile":"field","v0":0.82,"v1":1.5,"h1":20,"depth":50,"range":60}
inline void jsonNum(char* dst, size_t len, float v, uint8_t decimals) {
  if (isNum(v)) snprintf(dst, len, "%.*f", decimals, (double)v); else snprintf(dst, len, "null");
}

inline size_t toJson(const Calibration& c, char* buf, size_t len) {
  char v0[16], v1[16], h1[16], d[16];
  jsonNum(v0, sizeof v0, c.v0, 4); jsonNum(v1, sizeof v1, c.v1, 4); jsonNum(h1, sizeof h1, c.h1, 3); jsonNum(d, sizeof d, c.installDepthM, 3);
  int n = snprintf(buf, len, "{\"model\":\"%s\",\"profile\":\"%s\",\"v0\":%s,\"v1\":%s,\"h1\":%s,\"depth\":%s,\"range\":%d}",
                   GLT500T_SENSOR_MODEL, c.profile == PROFILE_FIELD ? "field" : "factory", v0, v1, h1, d, (int)GLT500T_SENSOR_RANGE_M);
  return n < 0 ? 0 : (size_t)n;
}

// Finds "key": in a flat JSON object; returns a pointer to the value or nullptr.
inline const char* jsonValue(const char* json, const char* key) {
  char pat[24];
  snprintf(pat, sizeof pat, "\"%s\"", key);
  const char* p = strstr(json, pat);
  if (!p) return nullptr;
  p += strlen(pat);
  while (*p == ' ' || *p == '\t') p++;
  if (*p != ':') return nullptr;
  p++;
  while (*p == ' ' || *p == '\t') p++;
  return p;
}

inline bool jsonFloat(const char* json, const char* key, float& out) {
  const char* p = jsonValue(json, key);
  if (!p) return false;
  if (strncmp(p, "null", 4) == 0) { out = NAN; return true; }
  char* end = nullptr;
  double v = strtod(p, &end);
  if (end == p) return false;
  out = (float)v;
  return true;
}

inline bool jsonString(const char* json, const char* key, char* out, size_t len) {
  const char* p = jsonValue(json, key);
  if (!p || *p != '"') return false;
  p++;
  size_t i = 0;
  while (*p && *p != '"' && i + 1 < len) out[i++] = *p++;
  out[i] = 0;
  return *p == '"';
}

// Parses and validates; `out` is changed only when the whole calibration is valid.
inline bool fromJson(const char* json, Calibration& out) {
  if (!json) return false;
  char model[12], profile[10];
  if (!jsonString(json, "model", model, sizeof model) || strcmp(model, GLT500T_SENSOR_MODEL) != 0) return false;
  if (!jsonString(json, "profile", profile, sizeof profile)) return false;
  Calibration c;
  if (strcmp(profile, "field") == 0) c.profile = PROFILE_FIELD;
  else if (strcmp(profile, "factory") == 0) c.profile = PROFILE_FACTORY;
  else return false;
  float range = NAN;
  if (!jsonFloat(json, "range", range) || range != GLT500T_SENSOR_RANGE_M) return false;
  jsonFloat(json, "v0", c.v0); jsonFloat(json, "v1", c.v1); jsonFloat(json, "h1", c.h1);
  if (!jsonFloat(json, "depth", c.installDepthM)) c.installDepthM = out.installDepthM;
  c.rangeM = range;
  c.verified = true;  // sent after an operator saved it in SCADA (status VALID)
  if (validate(c) != ERR_NONE) return false;
  out = c;
  return true;
}

// MQTT command handler: "GLT500T_CAL={json}". Returns true when stored in NVS.
inline bool handleCommand(const char* payload, Calibration& cal) {
  static const char* PREFIX = "GLT500T_CAL=";
  if (!payload || strncmp(payload, PREFIX, strlen(PREFIX)) != 0) return false;
  Calibration next = cal;
  if (!fromJson(payload + strlen(PREFIX), next)) return false;
  if (!save(next)) return false;
  cal = next;
  return true;
}

}  // namespace glt500t
